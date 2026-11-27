import { setImmediate } from "node:timers/promises";
import { Database } from "../src/storage/database.js";
import { Kairos } from "../src/engine.js";
import { defaultTuning, type Tuning } from "../src/config.js";
import { Tokens } from "../src/context/tokens.js";
import type {
  Action,
  Batch,
  MessageInput,
  Notification,
  Observer,
  Summarizer,
} from "../src/domain.js";

export function message(id: string, text = id, extra: Partial<MessageInput> = {}): MessageInput {
  return {
    conversation_id: "group",
    message_id: id,
    sender_id: "alice",
    bot_id: "bot",
    content: { text, attachments: [] },
    ...extra,
  };
}
export async function flush(): Promise<void> {
  await setImmediate();
  await setImmediate();
}
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
export function fixture(
  options: {
    path?: string;
    tuning?: Partial<Tuning>;
    observe?: (batch: Batch, signal: AbortSignal, checkpoint: () => void) => Promise<Action>;
    summarizer?: Summarizer;
    send?: (notification: Notification, signal: AbortSignal) => Promise<void>;
  } = {},
) {
  let now = 1_000_000;
  const db = new Database(options.path ?? ":memory:");
  const calls: Batch[] = [];
  const notifications: Notification[] = [];
  const observer: Observer = {
    observe: async (batch, signal, checkpoint) => {
      calls.push(structuredClone(batch));
      return options.observe ? options.observe(batch, signal, checkpoint) : "skip";
    },
  };
  const tuning = { ...defaultTuning, ...options.tuning };
  const engine = new Kairos({
    database: db,
    observer,
    summarizer: options.summarizer ?? { summarize: async () => "Earlier conversation background." },
    onTrigger: async (payload, signal) => {
      notifications.push(structuredClone(payload));
      await options.send?.(payload, signal);
    },
    now: () => now,
    tuning,
    tokens: new Tokens("o200k_base"),
  });
  return {
    db,
    engine,
    calls,
    notifications,
    get now() {
      return now;
    },
    at: (relative: number) => {
      now = 1_000_000 + relative;
    },
    step: async (relative: number) => {
      now = 1_000_000 + relative;
      engine.tick();
      await engine.idle();
      await flush();
    },
    close: async () => {
      await engine.stop();
      db.close();
    },
  };
}
