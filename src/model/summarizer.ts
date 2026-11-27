import { generateText, type LanguageModel } from "ai";
import type { MessageView, Summarizer } from "../domain.js";
import type { Tuning } from "../config.js";
import { BudgetExceeded, type Tokens } from "../context/tokens.js";

export class AISummarizer implements Summarizer {
  constructor(
    private readonly model: LanguageModel,
    private readonly instructions: string,
    private readonly tokens: Tokens,
    private readonly tuning: Tuning,
  ) {}
  async summarize(
    oldSummary: string,
    history: MessageView[],
    signal: AbortSignal,
  ): Promise<string> {
    const messages = [
      {
        role: "user" as const,
        content: JSON.stringify({ old_summary: oldSummary, history_segment: history }),
      },
    ];
    if (this.tokens.request(this.instructions, messages) > this.tuning.inputLimit)
      throw new BudgetExceeded("Summary input exceeds its hard limit");
    const result = await generateText({
      model: this.model,
      instructions: this.instructions,
      messages,
      maxOutputTokens: this.tuning.summaryTokens,
      maxRetries: 0,
      abortSignal: AbortSignal.any([signal, AbortSignal.timeout(this.tuning.summaryTimeoutMs)]),
    });
    if (result.finishReason === "length") throw new Error("Summary was truncated");
    return result.text;
  }
}
