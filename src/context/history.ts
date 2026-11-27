import type { Part, Snapshot } from "../domain.js";
import type { Messages } from "../storage/messages.js";
import type { Tokens } from "./tokens.js";
import { view } from "./views.js";

export class HistoryReader {
  constructor(
    private readonly messages: Messages,
    private readonly tokens: Tokens,
  ) {}
  history(snapshot: Snapshot, before: number | undefined, limit: number): unknown {
    const boundary =
      before === undefined
        ? Math.min(...snapshot.new.map((v) => snapshot.references[v.number]!.partId))
        : snapshot.references[before]?.partId;
    if (boundary === undefined)
      return { status: "missing", reason: "Unknown short message number" };
    const parts = this.messages
      .parts(snapshot.conversationId, 0, Math.min(snapshot.endPartId, boundary - 1))
      .slice(-limit);
    return this.bounded(parts.map((p) => this.numberedView(snapshot, p)));
  }
  reference(snapshot: Snapshot, number: number): unknown {
    const ref = snapshot.references[number];
    if (!ref?.replyId) return { status: "missing", reason: "No quote for this message" };
    const quoted = this.messages.get(snapshot.conversationId, ref.replyId);
    if (!quoted) {
      const original = this.messages.byPartIds([ref.partId])[0];
      const remote = original?.message.reply_to;
      if (
        remote?.content !== undefined &&
        !(
          remote.sent_at !== undefined &&
          original?.message.sent_at !== null &&
          remote.sent_at > original!.message.sent_at!
        )
      ) {
        return this.bounded([
          {
            author: remote.sender_id === snapshot.botId ? "bot" : "quoted author",
            text: remote.content,
          },
        ]);
      }
      return { status: "missing", reason: "引用原文不可用（本地历史中没有此记录）" };
    }
    const parts = this.messages
      .parts(snapshot.conversationId, 0, snapshot.endPartId)
      .filter((p) => p.sequence === quoted.sequence);
    if (!parts.length) return { status: "missing", reason: "引用原文不在本批可读取的历史范围内" };
    return this.bounded(parts.map((p) => this.numberedView(snapshot, p)));
  }
  private numberedView(snapshot: Snapshot, part: Part): ReturnType<typeof view> {
    const existing = Object.entries(snapshot.references).find(
      ([, ref]) => ref.partId === part.partId,
    );
    const number = existing
      ? Number(existing[0])
      : Math.max(0, ...Object.keys(snapshot.references).map(Number)) + 1;
    snapshot.references[number] = {
      partId: part.partId,
      ...(part.message.reply_to ? { replyId: part.message.reply_to.message_id } : {}),
    };
    return view(part, number, this.messages);
  }
  private bounded(data: unknown[]): unknown {
    if (!data.length) return { status: "missing", reason: "没有可读取的前文" };
    if (this.tokens.value(data) > 500)
      return {
        status: "too_large",
        reason: "前文存在，但超出本次读取预算；保留此缺口，不假装已经读完",
      };
    return { status: "available", messages: data };
  }
}
