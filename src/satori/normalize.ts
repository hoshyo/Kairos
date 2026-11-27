import h from "@satorijs/element";
import { z } from "zod";
import { messageSchema, type Message } from "../domain.js";

const identity = z.object({ id: z.string().min(1) });
export const eventSchema = z
  .object({
    id: z.number().int().nonnegative().optional(),
    sn: z.number().int().nonnegative().optional(),
    type: z.string(),
  })
  .passthrough();
const incoming = z.object({
  type: z.string(),
  login: z.object({ platform: z.string().min(1), user: identity }),
  user: identity.optional(),
  channel: identity,
  message: z.object({
    id: z.string().min(1),
    content: z.string().default(""),
    created_at: z.number().optional(),
    user: identity.optional(),
    quote: z.object({ id: z.string(), user: identity.optional() }).optional(),
  }),
});
export function conversationId(
  source: string,
  platform: string,
  bot: string,
  channel: string,
): string {
  return [source, platform, bot, channel].map(encodeURIComponent).join("/");
}
export function normalizeEvent(raw: unknown, source: string): Message {
  const event = incoming.parse(raw);
  const content: Message["content"] = { text: "", attachments: [] };
  const mentions: string[] = [];
  let reply: Message["reply_to"] = event.message.quote && {
    message_id: event.message.quote.id,
    sender_id: event.message.quote.user?.id,
  };
  function walk(elements: h[]): void {
    for (const element of elements) {
      if (element.type === "text") {
        content.text += String(element.attrs.content ?? "");
        continue;
      }
      if (element.type === "quote") {
        const author = element.children.find(
          (child) => child.type === "author" || child.type === "user",
        );
        if (!reply && typeof element.attrs.id === "string")
          reply = {
            message_id: element.attrs.id,
            ...(typeof author?.attrs.id === "string" ? { sender_id: author.attrs.id } : {}),
          };
        // A quoted @ belongs to the quoted author. It must never become a new mention.
        continue;
      }
      if (element.type === "at") {
        if (!element.attrs.type && typeof element.attrs.id === "string")
          mentions.push(element.attrs.id);
        content.text += element.attrs.type === "all" ? "[全体成员]" : "[提及]";
        continue;
      }
      if (["img", "image", "audio", "video", "file", "message"].includes(element.type)) {
        content.attachments.push({
          type: element.type === "message" ? "forward" : element.type,
          ...(typeof element.attrs.src === "string" ? { url: element.attrs.src } : {}),
          ...(typeof element.attrs.title === "string" ? { name: element.attrs.title } : {}),
        });
        continue;
      }
      if (element.type === "br") content.text += "\n";
      walk(element.children);
    }
  }
  walk(h.parse(event.message.content));
  const sender =
    event.user?.id ??
    event.message.user?.id ??
    (event.type === "send" ? event.login.user.id : undefined);
  if (!sender) throw new Error("Message has no actual sender");
  return messageSchema.parse({
    conversation_id: conversationId(
      source,
      event.login.platform,
      event.login.user.id,
      event.channel.id,
    ),
    message_id: event.message.id,
    sender_id: sender,
    bot_id: event.login.user.id,
    content,
    mentions,
    reply_to: reply,
    sent_at: event.message.created_at ?? null,
    raw,
  });
}

export function routing(raw: unknown): { platform: string; bot: string; channel: string } {
  const value = incoming.parse(raw);
  return { platform: value.login.platform, bot: value.login.user.id, channel: value.channel.id };
}
