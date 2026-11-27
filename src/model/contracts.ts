import { z } from "zod";
import { actionSchema, type Snapshot } from "../domain.js";

export const historyInput = z.object({
  before: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      "Read before this short message number; omit for history before the current new messages.",
    ),
  limit: z.number().int().min(1).max(8).default(4),
});
export const referenceInput = z.object({
  number: z
    .number()
    .int()
    .positive()
    .describe("Short number of the message whose quote is needed."),
});
export const historyDescription =
  "Read earlier messages in this conversation, bounded by this frozen observation window. Returned history is background, not new input.";
export const referenceDescription =
  "Read the quoted message for a short message number. Missing or oversized sources are explicitly marked; never fetch future conversation.";
export const contracts = {
  output: z.toJSONSchema(actionSchema),
  tools: {
    read_history: { description: historyDescription, input: z.toJSONSchema(historyInput) },
    read_reference: { description: referenceDescription, input: z.toJSONSchema(referenceInput) },
  },
};
export function snapshotData(snapshot: Snapshot): object {
  return {
    summary: snapshot.summary,
    recent: snapshot.recent,
    new: snapshot.new,
    ...(snapshot.historyOmitted
      ? { history_notice: "较早的部分背景未放入本次请求；原记录仍可按本批时间范围读取。" }
      : {}),
  };
}
