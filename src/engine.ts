import {
  actionSchema,
  messageSchema,
  silentLog,
  type Log,
  type MessageInput,
  type Observer,
  type OnTrigger,
  type Part,
  type Summarizer,
  type Batch,
} from "./domain.js";
import { defaultTuning, retryDelay, type Tuning } from "./config.js";
import { Database } from "./storage/database.js";
import { Messages } from "./storage/messages.js";
import { Batches, BatchInvalidated } from "./storage/batches.js";
import { Summaries } from "./storage/summaries.js";
import { Scheduler } from "./scheduling.js";
import { Notifications } from "./notifications.js";
import { Tokens, fragmentMessage } from "./context/tokens.js";
import { ContextManager } from "./context/manager.js";
import { abortable } from "./abort.js";

interface EngineOptions {
  database: Database;
  observer: Observer;
  summarizer: Summarizer;
  onTrigger: OnTrigger;
  observerPrompt?: string;
  summaryPrompt?: string;
  tokens?: Tokens;
  tuning?: Tuning;
  now?: () => number;
  log?: Log;
}

export class Kairos {
  readonly messages: Messages;
  readonly batches: Batches;
  readonly context: ContextManager;
  private readonly scheduler: Scheduler;
  private readonly notifications: Notifications;
  private readonly tuning: Tuning;
  private readonly tokens: Tokens;
  private readonly now: () => number;
  private readonly log: Log;
  private readonly active = new Map<string, AbortController>();
  private readonly tasks = new Set<Promise<void>>();
  private readonly preparationRetry = new Map<string, number>();
  private readonly backgroundCheckAt = new Map<string, number>();
  private timer?: ReturnType<typeof setInterval>;
  private stopping = false;
  private lastBacklogWarning = 0;
  private nextConversation = 0;

  constructor(private readonly options: EngineOptions) {
    this.tuning = options.tuning ?? defaultTuning;
    this.tokens = options.tokens ?? new Tokens();
    this.now = options.now ?? Date.now;
    this.log = options.log ?? silentLog;
    this.messages = new Messages(options.database);
    this.batches = new Batches(options.database);
    this.scheduler = new Scheduler(options.database);
    this.context = new ContextManager(
      this.messages,
      new Summaries(options.database),
      options.summarizer,
      this.tokens,
      this.tuning,
      options.observerPrompt ?? "",
      options.summaryPrompt ?? "",
      this.log,
      this.now,
    );
    this.notifications = new Notifications(
      options.database,
      options.onTrigger,
      this.tuning,
      this.log,
      this.now,
    );
  }

  receive(
    input: MessageInput,
    checkpoint?: { source: string; sequence: number; reset?: boolean },
  ): { duplicate: boolean; sequence: number } {
    const message = messageSchema.parse(input);
    const now = this.now();
    let direct = false;
    const result = this.options.database.transaction(() => {
      const existing = this.messages.get(message.conversation_id, message.message_id);
      if (existing) {
        if (checkpoint)
          this.options.database.saveCursor(
            checkpoint.source,
            checkpoint.sequence,
            checkpoint.reset,
          );
        return { duplicate: true, sequence: existing.sequence };
      }
      if (message.reply_to && !message.reply_to.sender_id) {
        const quoted = this.messages.get(message.conversation_id, message.reply_to.message_id);
        if (quoted) message.reply_to.sender_id = quoted.message.sender_id;
      }
      const background = message.background_only || message.sender_id === message.bot_id;
      direct =
        !background &&
        (message.force_trigger ||
          message.mentions.includes(message.bot_id) ||
          message.reply_to?.sender_id === message.bot_id);
      const record = this.messages.insert(
        message,
        fragmentMessage(message, this.tuning.newTokens),
        background ? "background" : "pending",
        now,
      );
      if (direct)
        this.batches.makeDirect(record.sequence, message.conversation_id, message.message_id, now);
      // 消息和恢复序号一起可靠保存；推进接收进度不需要等待模型或回调完成。
      if (checkpoint)
        this.options.database.saveCursor(checkpoint.source, checkpoint.sequence, checkpoint.reset);
      return { duplicate: false, sequence: record.sequence };
    });
    if (!result.duplicate) {
      if (direct) this.scheduler.related(message.conversation_id, message.sender_id, now);
      if (message.sender_id === message.bot_id && !message.background_only) {
        this.scheduler.related(message.conversation_id, message.reply_to?.sender_id, now);
        for (const member of message.mentions)
          this.scheduler.related(message.conversation_id, member, now);
      }
    }
    this.notifications.pump();
    return result;
  }

  resolveReply(
    sequence: number,
    senderId?: string,
    missing = false,
    content?: string,
    sentAt?: number,
  ): void {
    const record = this.messages.bySequence(sequence);
    const message = record.message;
    const direct =
      senderId === message.bot_id &&
      message.sender_id !== message.bot_id &&
      !message.background_only;
    const cancelled = this.options.database.transaction(() => {
      this.messages.updateReply(sequence, senderId, missing, content, sentAt);
      return direct
        ? this.batches.makeDirect(sequence, message.conversation_id, message.message_id, this.now())
        : [];
    });
    if (direct) this.scheduler.related(message.conversation_id, message.sender_id, this.now());
    if (cancelled.length)
      this.active
        .get(message.conversation_id)
        ?.abort(new BatchInvalidated("Quote resolved to the bot"));
    this.notifications.pump();
  }

  start(): void {
    if (this.timer) return;
    this.stopping = false;
    this.timer = setInterval(() => this.tick(), this.tuning.tickMs);
    this.tick();
  }
  tick(): void {
    if (this.stopping) return;
    this.notifications.pump();
    const now = this.now();
    if (now - this.lastBacklogWarning >= 30_000) {
      this.lastBacklogWarning = now;
      const count = this.messages.pendingCount();
      if (count >= this.tuning.backlogWarning) this.log("queue.backlog", { pendingParts: count });
    }
    const conversations = this.messages.conversations();
    const offset = this.nextConversation % Math.max(1, conversations.length);
    const ordered = [...conversations.slice(offset), ...conversations.slice(0, offset)];
    for (const id of ordered) {
      const pending = this.messages.pending(id);
      const ready = this.scheduler.ready(id, pending, now);
      if (this.active.has(id) || this.active.size >= this.tuning.maxConcurrent) continue;
      if ((this.preparationRetry.get(id) ?? 0) > now) continue;
      const retry = this.batches.due(id, now);
      if (!retry && !ready) {
        if ((this.backgroundCheckAt.get(id) ?? 0) > now) continue;
        this.backgroundCheckAt.set(id, now + this.tuning.backgroundSummaryMs);
        if (!this.context.backgroundDue(id, now)) continue;
      }
      this.nextConversation = conversations.indexOf(id) + 1;
      const controller = new AbortController();
      this.active.set(id, controller);
      const task = this.run(id, retry, ready ? pending : [], controller.signal)
        .catch((error) => {
          this.preparationRetry.set(id, this.now() + this.tuning.retryMs);
          this.log("worker.retry", {
            conversationId: id,
            reason: error instanceof Error ? error.name : "Error",
          });
        })
        .finally(() => {
          this.active.delete(id);
          this.tasks.delete(task);
        });
      this.tasks.add(task);
    }
  }
  private async run(
    id: string,
    retry: ReturnType<Batches["due"]>,
    pending: Part[],
    signal: AbortSignal,
  ): Promise<void> {
    if (!retry && !pending.length) {
      await this.context.compress(id, Number.MAX_SAFE_INTEGER, [], signal);
      return;
    }
    const batch = retry ?? (await this.prepareBatch(id, pending, signal));
    if (batch) await this.observeBatch(id, batch, retry !== undefined, signal);
  }

  private async prepareBatch(
    id: string,
    pending: Part[],
    signal: AbortSignal,
  ): Promise<Batch | undefined> {
    this.scheduler.started(id, this.messages.pendingTail(id), this.now());
    const started = this.now();
    try {
      const prepared = await this.context.prepare(pending, signal);
      signal.throwIfAborted();
      const batch = this.batches.create(prepared.parts, prepared.snapshot, this.now());
      this.log("batch.frozen", {
        id: batch.id,
        preparationMs: this.now() - started,
        waitingMs: started - pending[0]!.receivedAt,
      });
      return batch;
    } catch (error) {
      if (signal.aborted || error instanceof BatchInvalidated) return;
      // 压缩失败也保留独立的待重试批次，让后续消息继续观察。
      // 保存的是这批原来的上下文，技术失败不能伪装成 skip。
      const parts = this.context.candidates(pending);
      const batch = this.batches.create(parts, this.context.snapshot(parts), this.now());
      this.batches.fail(batch, this.now() + this.tuning.retryMs, "Input preparation failed");
      return;
    }
  }

  private async observeBatch(
    id: string,
    batch: Batch,
    retry: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const started = this.now();
    try {
      if (retry)
        await this.context.prepareRetry(batch.snapshot, signal, () =>
          this.batches.checkpoint(batch),
        );
      const attemptSignal = AbortSignal.any([
        signal,
        AbortSignal.timeout(this.tuning.observationTimeoutMs),
      ]);
      const action = await abortable(
        this.options.observer.observe(batch, attemptSignal, () => {
          attemptSignal.throwIfAborted();
          this.batches.checkpoint(batch);
        }),
        attemptSignal,
      );
      attemptSignal.throwIfAborted();
      actionSchema.parse({ action });
      if (this.batches.complete(batch, action, this.now())) {
        this.scheduler.result(id, action, this.now());
        this.log("observation.completed", {
          id: batch.id,
          action,
          elapsedMs: this.now() - started,
        });
      }
      this.notifications.pump();
    } catch (error) {
      if (!this.batches.active(batch.id)) return;
      this.batches.fail(
        batch,
        this.now() + retryDelay(batch.attempts, this.tuning),
        error instanceof Error ? error.name : "Observation failed",
      );
      this.log("observation.retry", { id: batch.id, elapsedMs: this.now() - started });
    }
  }
  async idle(): Promise<void> {
    await Promise.allSettled(this.tasks);
  }
  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = undefined;
    for (const controller of this.active.values()) controller.abort(new Error("Service stopping"));
    await this.idle();
    await this.notifications.stop();
  }
}
