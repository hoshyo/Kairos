import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createAnthropic } from "@ai-sdk/anthropic";
import { wrapLanguageModel, type LanguageModel } from "ai";
import { secret, type Config } from "../config.js";

function createProviderModel(config: Config["observer"]) {
  const apiKey = secret(config.apiKeyEnv)!;
  if (config.provider === "openai")
    return createOpenAI({ apiKey, baseURL: config.baseURL })(config.model);
  if (config.provider === "anthropic")
    return createAnthropic({ apiKey, baseURL: config.baseURL })(config.model);
  if (!config.baseURL) throw new Error("openai-compatible requires baseURL");
  return createOpenAICompatible({
    name: "kairos-compatible",
    apiKey,
    baseURL: config.baseURL,
    supportsStructuredOutputs: true,
  })(config.model);
}

export function createModel(config: Config["observer"]): LanguageModel {
  const model = createProviderModel(config);
  const reasoning = config.reasoningEffort;
  if (reasoning === undefined) return model;
  // 在模型层设置，确保观察的工具续接、重试和独立摘要均使用配置的推理强度。
  // 由 SDK 将统一参数转换为 Responses 的 reasoning.effort 或兼容接口字段。
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      transformParams: async ({ params }) => ({ ...params, reasoning }),
    },
  });
}
