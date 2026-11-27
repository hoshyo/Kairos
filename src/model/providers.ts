import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createAnthropic } from "@ai-sdk/anthropic";
import type { LanguageModel } from "ai";
import { secret, type Config } from "../config.js";

export function createModel(config: Config["observer"]): LanguageModel {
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
