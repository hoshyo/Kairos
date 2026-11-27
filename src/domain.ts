import type { ModelMessage } from "ai";
import { z } from "zod";

export const attachmentSchema = z.object({
  type: z.string(),
  url: z.string().optional(),
  name: z.string().optional(),
});
export const messageSchema = z.object({
  conversation_id: z.string().min(1),
  message_id: z.string().min(1),
  sender_id: z.string().min(1),
  bot_id: z.string().min(1),
  content: z.object({ text: z.string(), attachments: z.array(attachmentSchema).default([]) }),
  mentions: z.array(z.string()).default([]),
  reply_to: z
    .object({
      message_id: z.string(),
      sender_id: z.string().optional(),
      missing: z.boolean().optional(),
      content: z.string().optional(),
      sent_at: z.number().finite().optional(),
    })
    .optional(),
  sent_at: z.number().finite().nullable().default(null),
  force_trigger: z.boolean().default(false),
  background_only: z.boolean().default(false),
  raw: z.unknown().optional(),
});
export type Message = z.infer<typeof messageSchema>;
export type MessageInput = z.input<typeof messageSchema>;
export const actionSchema = z.strictObject({ action: z.enum(["wake", "skip"]) });
export type Action = z.infer<typeof actionSchema>["action"];
export type MessageStatus = "pending" | "observed" | "direct" | "background";
export interface Notification {
  delivery_id: string;
  conversation_id: string;
  observation_window_end_message_id: string;
}
export interface Fragment {
  text: string;
  attachments: Message["content"]["attachments"];
  index: number;
  total: number;
  start: number;
  end: number;
}
export interface StoredMessage {
  sequence: number;
  receivedAt: number;
  alias: string;
  status: MessageStatus;
  message: Message;
  deliveryId: string | null;
}
export interface Part extends StoredMessage {
  partId: number;
  fragment: Fragment;
  state: "pending" | "batched" | "done";
}
export interface MessageView {
  number: number;
  author: string;
  text: string;
  attachments?: Message["content"]["attachments"];
  fragment?: Pick<Fragment, "index" | "total" | "start" | "end">;
  reply?: { author?: string; missing?: boolean };
  status?: string;
  time?: string;
}
export interface Summary {
  text: string;
  throughPartId: number;
  lastAttemptAt: number;
}
export interface Snapshot {
  conversationId: string;
  botId: string;
  endPartId: number;
  summary: string;
  recent: MessageView[];
  new: MessageView[];
  // Real platform IDs stay outside the model's data view.
  references: Record<number, { partId: number; replyId?: string }>;
  steps: ModelMessage[];
  reads: Record<string, unknown>;
  protectedNumbers?: number[];
  historyOmitted?: boolean;
}
export interface Batch {
  id: string;
  conversationId: string;
  partIds: number[];
  endMessageId: string;
  snapshot: Snapshot;
  attempts: number;
  dueAt: number;
  createdAt: number;
}
export type Log = (event: string, fields?: Record<string, unknown>) => void;
export const silentLog: Log = () => {};
export type OnTrigger = (notification: Notification, signal: AbortSignal) => Promise<void>;

export interface Observer {
  observe(batch: Batch, signal: AbortSignal, checkpoint: () => void): Promise<Action>;
}
export interface Summarizer {
  summarize(oldSummary: string, history: MessageView[], signal: AbortSignal): Promise<string>;
}
