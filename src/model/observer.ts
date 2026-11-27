import { generateText, Output, stepCountIs, tool, type LanguageModel, type ModelMessage } from "ai";
import { actionSchema, type Action, type Batch, type Observer } from "../domain.js";
import type { Tuning } from "../config.js";
import { BudgetExceeded, type Tokens } from "../context/tokens.js";
import type { HistoryReader } from "../context/history.js";
import { trimBackground } from "../context/views.js";
import {
  contracts,
  historyDescription,
  historyInput,
  referenceDescription,
  referenceInput,
  snapshotData,
} from "./contracts.js";

export class AIObserver implements Observer {
  constructor(
    private readonly model: LanguageModel,
    private readonly instructions: string,
    private readonly history: HistoryReader,
    private readonly tokens: Tokens,
    private readonly tuning: Tuning,
  ) {}

  async observe(batch: Batch, signal: AbortSignal, checkpoint: () => void): Promise<Action> {
    const snapshot = batch.snapshot;
    const existingSteps = structuredClone(snapshot.steps);
    let readTokens = 0;
    const baseMessage = (): ModelMessage => ({
      role: "user",
      content: JSON.stringify(snapshotData(snapshot)),
    });
    const read = (key: string, get: () => unknown): unknown => {
      signal.throwIfAborted();
      if (!(key in snapshot.reads)) {
        snapshot.reads[key] = get();
        checkpoint();
      }
      const value = snapshot.reads[key];
      readTokens += this.tokens.value(value) + 40;
      return readTokens <= 800
        ? value
        : { status: "budget_limit", reason: "本轮读取预算已用完，依据已取得的前文继续判断。" };
    };
    const result = await generateText({
      model: this.model,
      instructions: this.instructions,
      messages: [baseMessage(), ...existingSteps],
      output: Output.object({ schema: actionSchema }),
      // 给历史读取后的最终判断留一步；关闭 SDK 隐式重试，避免绕过两次调用上限。
      stopWhen: stepCountIs(2),
      maxRetries: 0,
      maxOutputTokens: 384,
      abortSignal: signal,
      toolCallConcurrency: 1,
      tools: {
        read_history: tool({
          description: historyDescription,
          inputSchema: historyInput,
          execute: ({ before, limit }) =>
            read(`history:${before ?? "new"}:${limit}`, () =>
              this.history.history(snapshot, before, limit),
            ),
        }),
        read_reference: tool({
          description: referenceDescription,
          inputSchema: referenceInput,
          execute: ({ number }) =>
            read(`reference:${number}`, () => this.history.reference(snapshot, number)),
        }),
      },
      prepareStep: ({ messages, stepNumber }) => {
        signal.throwIfAborted();
        let next = messages;
        // 重试时只压缩本批保留的前文，绝不能读取包含后来发言的最新群摘要。
        while (
          this.tokens.request(this.instructions, next, contracts) >= this.tuning.compressAt &&
          trimBackground(snapshot)
        ) {
          next = [baseMessage(), ...messages.slice(1)];
        }
        if (this.tokens.request(this.instructions, next, contracts) > this.tuning.inputLimit)
          throw new BudgetExceeded("Observation input exceeds its hard limit");
        checkpoint();
        return { messages: next, ...(stepNumber === 1 ? { toolChoice: "none" as const } : {}) };
      },
      onStepEnd: (step) => {
        if (!step.toolCalls.length) return;
        // 下一次模型调用前成对保存工具调用和结果。
        // 此后即使超时，重试仍沿用原读取结果和原窗口边界。
        snapshot.steps = [...existingSteps, ...step.response.messages];
        checkpoint();
      },
    });
    signal.throwIfAborted();
    if (result.finishReason !== "stop") throw new Error("Observation did not finish normally");
    return actionSchema.parse(result.output).action;
  }
}
