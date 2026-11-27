import type { MessageView, Part, Snapshot } from "../domain.js";
import type { Messages } from "../storage/messages.js";

export function view(part: Part, number: number, messages: Messages): MessageView {
  const { fragment, message } = part;
  const reference = message.reply_to;
  return {
    number,
    author: part.alias,
    text: fragment.text,
    ...(fragment.attachments.length ? { attachments: fragment.attachments } : {}),
    ...(fragment.total > 1
      ? {
          fragment: {
            index: fragment.index,
            total: fragment.total,
            start: fragment.start,
            end: fragment.end,
          },
        }
      : {}),
    ...(reference
      ? {
          reply: {
            ...(reference.sender_id
              ? {
                  author: messages.alias(
                    message.conversation_id,
                    reference.sender_id,
                    message.bot_id,
                  ),
                }
              : {}),
            ...(reference.missing ? { missing: true } : {}),
          },
        }
      : {}),
    status: part.deliveryId ? "notified (not consumer completion)" : part.status,
    ...(message.sent_at === null ? {} : { time: new Date(message.sent_at).toISOString() }),
  };
}

export function makeSnapshot(
  recent: Part[],
  current: Part[],
  summary: string,
  messages: Messages,
): Snapshot {
  const last = current.at(-1)!;
  const snapshot: Snapshot = {
    conversationId: last.message.conversation_id,
    botId: last.message.bot_id,
    endPartId: last.partId,
    summary,
    recent: [],
    new: [],
    references: {},
    steps: [],
    reads: {},
  };
  for (const [index, part] of [...recent, ...current].entries()) {
    const number = index + 1;
    snapshot.references[number] = {
      partId: part.partId,
      ...(part.message.reply_to ? { replyId: part.message.reply_to.message_id } : {}),
    };
    const formatted = view(part, number, messages);
    if (index < recent.length) snapshot.recent.push(formatted);
    else {
      delete formatted.status;
      snapshot.new.push(formatted);
    }
  }
  return snapshot;
}

export function trimBackground(snapshot: Snapshot): boolean {
  const protectedNumbers = new Set(
    snapshot.protectedNumbers ?? snapshot.recent.slice(-3).map((v) => v.number),
  );
  const index = snapshot.recent.findIndex((v) => !protectedNumbers.has(v.number));
  if (index < 0) return false;
  snapshot.recent.splice(index, 1);
  snapshot.historyOmitted = true;
  return true;
}
