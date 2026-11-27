import type { Config } from "../config.js";
import type { Kairos } from "../engine.js";
import type { Log, StoredMessage } from "../domain.js";
import { routing } from "./normalize.js";

/** Asynchronous quote-author lookup is independent of both reception and observation. */
export class ReferenceResolver {
  private readonly active = new Map<number, Promise<void>>();
  private readonly retryAt = new Map<number, number>();
  private readonly shutdown = new AbortController();
  constructor(
    private readonly config: Config["satori"],
    private readonly token: string | undefined,
    private readonly engine: Kairos,
    private readonly log: Log,
  ) {}

  pump(): void {
    if (this.shutdown.signal.aborted) return;
    for (const record of this.engine.messages.unresolvedReplies()) {
      if (!record.message.conversation_id.startsWith(`${encodeURIComponent(this.config.source)}/`))
        continue;
      if (this.active.size >= 4) break;
      if (this.active.has(record.sequence) || (this.retryAt.get(record.sequence) ?? 0) > Date.now())
        continue;
      const task = this.resolve(record).finally(() => this.active.delete(record.sequence));
      this.active.set(record.sequence, task);
    }
  }
  private async resolve(record: StoredMessage): Promise<void> {
    try {
      const route = routing(record.message.raw);
      const response = await fetch(`${this.config.baseURL.replace(/\/$/, "")}/message.get`, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(5000)]),
        headers: {
          "Content-Type": "application/json",
          "Satori-Platform": route.platform,
          "Satori-User-ID": route.bot,
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        },
        body: JSON.stringify({
          channel_id: route.channel,
          message_id: record.message.reply_to!.message_id,
        }),
      });
      if (response.status === 404 || response.status === 410) {
        await response.body?.cancel();
        this.engine.resolveReply(record.sequence, undefined, true);
        return;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Satori returned ${response.status}`);
      }
      const value = (await response.json()) as {
        id?: string;
        user?: { id?: string };
        content?: string;
        created_at?: number;
      };
      if (value.id !== record.message.reply_to!.message_id)
        throw new Error("Satori returned a different quoted message");
      this.shutdown.signal.throwIfAborted();
      this.engine.resolveReply(
        record.sequence,
        value.user?.id,
        !value.user?.id,
        value.content,
        value.created_at,
      );
      this.retryAt.delete(record.sequence);
    } catch {
      if (this.shutdown.signal.aborted) return;
      this.retryAt.set(record.sequence, Date.now() + 5000);
      this.log("reference.retry", { messageSequence: record.sequence });
    }
  }
  async stop(): Promise<void> {
    this.shutdown.abort();
    await Promise.allSettled(this.active.values());
  }
}
