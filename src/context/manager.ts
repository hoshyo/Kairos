import type { Tuning } from "../config.js";
import type { Log, Part, Snapshot, Summarizer } from "../domain.js";
import type { Messages } from "../storage/messages.js";
import type { Summaries } from "../storage/summaries.js";
import { contracts, snapshotData } from "../model/contracts.js";
import { makeSnapshot, trimBackground, view } from "./views.js";
import { BudgetExceeded, type Tokens } from "./tokens.js";
import { abortable } from "../abort.js";

export class ContextManager {
  constructor(
    private readonly messages: Messages,
    private readonly summaries: Summaries,
    private readonly summarizer: Summarizer,
    readonly tokens: Tokens,
    private readonly tuning: Tuning,
    private readonly observerPrompt: string,
    private readonly summaryPrompt: string,
    private readonly log: Log,
    private readonly now: () => number,
  ) {}

  inputSize(snapshot: Snapshot): number {
    return this.tokens.request(
      this.observerPrompt,
      [{ role: "user", content: JSON.stringify(snapshotData(snapshot)) }, ...snapshot.steps],
      contracts,
    );
  }
  candidates(pending: Part[]): Part[] {
    const selected: Part[] = [];
    let size = 0;
    for (const part of pending) {
      const first = selected[0];
      // 长消息的分段不和别人的消息混批。这样一次 wake 就能结束该长消息的剩余观察，
      // 无需猜测模型究竟因哪个人的哪一句话而唤醒。
      if (
        first &&
        (first.fragment.total > 1 || part.fragment.total > 1) &&
        first.sequence !== part.sequence
      )
        break;
      const nextSize = this.tokens.value(part.fragment);
      if (
        selected.length &&
        (selected.length >= this.tuning.batchMessages || size + nextSize > this.tuning.newTokens)
      )
        break;
      selected.push(part);
      size += nextSize;
    }
    return selected;
  }
  snapshot(parts: Part[]): Snapshot {
    const first = parts[0]!;
    const summary = this.summaries.get(first.message.conversation_id);
    if (summary.throughPartId >= first.partId)
      throw new Error("Summary crossed an unfinished observation");
    const history = this.messages.parts(
      first.message.conversation_id,
      summary.throughPartId,
      first.partId - 1,
    );
    const snapshot = makeSnapshot(history, parts, summary.text, this.messages);
    const protectedIds = this.protectedSequences(history, parts, 3);
    const sameMessage = history.filter((p) => p.sequence === first.sequence).slice(-2);
    snapshot.protectedNumbers = history.flatMap((part, index) => {
      const protect =
        part.sequence === first.sequence
          ? sameMessage.some((p) => p.partId === part.partId)
          : protectedIds.has(part.sequence);
      return protect ? [index + 1] : [];
    });
    return snapshot;
  }
  async prepare(
    pending: Part[],
    signal: AbortSignal,
  ): Promise<{ parts: Part[]; snapshot: Snapshot }> {
    const parts = this.candidates(pending);
    let snapshot = this.snapshot(parts);
    while (this.inputSize(snapshot) >= this.tuning.compressAt) {
      const compressed = await this.compress(
        parts[0]!.message.conversation_id,
        parts[0]!.partId - 1,
        parts,
        signal,
      );
      if (!compressed) break;
      snapshot = this.snapshot(parts);
      if (this.inputSize(snapshot) <= this.tuning.targetTokens) break;
    }
    // Reserve room for one tool step. New messages and necessary references are never truncated.
    const initialLimit = Math.min(this.tuning.inputLimit - 1100, this.tuning.compressAt - 1100);
    while (this.inputSize(snapshot) > initialLimit && trimBackground(snapshot)) {
      /* Keep required context. */
    }
    while (this.inputSize(snapshot) > initialLimit && parts.length > 1) {
      parts.pop();
      // 拆小批次后重建边界，不能把被拆到下一批的消息作为这一批的前文。
      snapshot = this.snapshot(parts);
      while (this.inputSize(snapshot) > initialLimit && trimBackground(snapshot)) {
        /* Same window, fewer new messages. */
      }
    }
    return { parts, snapshot };
  }
  async prepareRetry(
    snapshot: Snapshot,
    signal: AbortSignal,
    checkpoint: () => void,
  ): Promise<void> {
    while (this.inputSize(snapshot) >= this.tuning.compressAt) {
      const protectedNumbers = new Set(snapshot.protectedNumbers);
      const segment = [];
      for (const item of snapshot.recent) {
        if (protectedNumbers.has(item.number) || item.status === "pending") break;
        if (this.tokens.value([...segment, item]) > this.tuning.summarySegmentTokens) break;
        segment.push(item);
      }
      if (!segment.length) break;
      const text = await this.summarize(snapshot.summary, segment, signal);
      if (!text || this.tokens.text(text) > this.tuning.summaryTokens * 1.5)
        throw new BudgetExceeded("Retry summary was empty or too long");
      signal.throwIfAborted();
      snapshot.summary = text;
      snapshot.recent.splice(0, segment.length);
      checkpoint();
      if (this.inputSize(snapshot) <= this.tuning.targetTokens) break;
    }
    while (this.inputSize(snapshot) >= this.tuning.compressAt && trimBackground(snapshot)) {
      /* Frozen history only. */
    }
    checkpoint();
  }
  private protectedSequences(history: Part[], current: Part[], keep: number): Set<number> {
    const sequences = [...new Set(history.map((p) => p.sequence))];
    const protectedIds = new Set(sequences.slice(-keep));
    const lastBot = history.findLast((p) => p.message.sender_id === p.message.bot_id);
    if (lastBot) protectedIds.add(lastBot.sequence);
    for (const part of current) {
      const replyId = part.message.reply_to?.message_id;
      const quoted = replyId && this.messages.get(part.message.conversation_id, replyId);
      if (quoted) protectedIds.add(quoted.sequence);
    }
    return protectedIds;
  }
  private compressible(id: string, through: number, current: Part[]): Part[] {
    const summary = this.summaries.get(id);
    const history = this.messages.parts(id, summary.throughPartId, through);
    const protectedIds = this.protectedSequences(history, current, this.tuning.recentMessages);
    const eligible: Part[] = [];
    for (const part of history) {
      // 摘要覆盖范围只越过连续可压缩的旧记录。
      // 即使部分分段已经 skip，只要整条消息尚未完成，也不能提前摘要。
      if (part.status === "pending" || part.state !== "done" || protectedIds.has(part.sequence))
        break;
      eligible.push(part);
    }
    return eligible;
  }
  backgroundDue(id: string, now: number): boolean {
    const summary = this.summaries.get(id);
    return (
      now - summary.lastAttemptAt >= this.tuning.backgroundSummaryMs &&
      this.tokens.value(
        this.compressible(id, Number.MAX_SAFE_INTEGER, []).map((p) => p.fragment),
      ) >= this.tuning.summarySegmentTokens
    );
  }
  async compress(
    id: string,
    through: number,
    current: Part[],
    signal: AbortSignal,
  ): Promise<boolean> {
    const before = this.summaries.get(id);
    const eligible = this.compressible(id, through, current);
    const segment: Part[] = [];
    for (const part of eligible) {
      const proposed = [...segment, part];
      const data = proposed.map((p, i) => view(p, i + 1, this.messages));
      if (
        this.tokens.value(data) > this.tuning.summarySegmentTokens ||
        this.tokens.request(this.summaryPrompt, {
          old_summary: before.text,
          history_segment: data,
        }) > this.tuning.inputLimit
      )
        break;
      segment.push(part);
    }
    if (!segment.length) return false;
    this.summaries.attempted(id, this.now());
    const started = this.now();
    const text = await this.summarize(
      before.text,
      segment.map((p, i) => view(p, i + 1, this.messages)),
      signal,
    );
    if (!text || this.tokens.text(text) > this.tuning.summaryTokens * 1.5)
      throw new BudgetExceeded("Summary was empty or too long");
    signal.throwIfAborted();
    const latest = this.messages.byPartIds(segment.map((p) => p.partId));
    if (
      latest.length !== segment.length ||
      latest.some((p) => p.state !== "done" || p.status === "pending")
    )
      return false;
    const replaced = this.summaries.replace(id, before, text, segment.at(-1)!.partId);
    if (replaced)
      this.log("summary.updated", {
        conversationId: id,
        parts: segment.length,
        elapsedMs: this.now() - started,
      });
    return replaced;
  }
  private async summarize(
    oldSummary: string,
    segment: ReturnType<typeof view>[],
    signal: AbortSignal,
  ): Promise<string> {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(this.tuning.summaryTimeoutMs)]);
    return (
      await abortable(this.summarizer.summarize(oldSummary, segment, bounded), bounded)
    ).trim();
  }
}
