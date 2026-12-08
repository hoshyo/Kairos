import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const positive = z.number().int().positive();
const httpURL = z
  .url()
  .refine(
    (value) => ["http:", "https:"].includes(new URL(value).protocol),
    "Use an http:// or https:// URL",
  );
const provider = z.object({
  provider: z.enum(["openai", "openai-compatible", "anthropic"]),
  model: z.string().min(1),
  apiKeyEnv: z.string().min(1),
  baseURL: httpURL.optional(),
  reasoningEffort: z
    .enum(["provider-default", "none", "minimal", "low", "medium", "high", "xhigh", "max"])
    .optional(),
});
export const tuningSchema = z
  .object({
    tickMs: positive.default(25),
    maxConcurrent: positive.default(4),
    batchMessages: positive.default(16),
    newTokens: positive.default(1200),
    inputLimit: positive.max(6000).default(6000),
    compressAt: positive.default(4900),
    targetTokens: positive.default(3000),
    summarySegmentTokens: positive.default(2000),
    summaryTokens: positive.default(400),
    recentMessages: positive.default(12),
    backgroundSummaryMs: positive.default(20_000),
    observationTimeoutMs: positive.default(10_000),
    summaryTimeoutMs: positive.default(15_000),
    retryMs: positive.default(3000),
    retryMaxMs: positive.default(60_000),
    notificationTimeoutMs: positive.default(5000),
    notificationConcurrency: positive.default(8),
    backlogWarning: positive.default(1000),
  })
  .refine((v) => v.targetTokens < v.compressAt && v.compressAt < v.inputLimit, {
    message: "Require targetTokens < compressAt < inputLimit.",
  })
  .refine((v) => v.newTokens < v.targetTokens && v.summaryTokens < v.summarySegmentTokens, {
    message: "New-message and summary budgets must leave room for instructions and context.",
  });
export type Tuning = z.infer<typeof tuningSchema>;
export const defaultTuning = tuningSchema.parse({});
export const configSchema = z.object({
  database: z.string().default("data/kairos.sqlite"),
  tokenizer: z.enum(["utf8-bytes", "o200k_base", "cl100k_base"]).default("utf8-bytes"),
  observer: provider,
  summarizer: provider,
  botName: z.string().default("机器人"),
  participation: z.string().default("只识别面向机器人及对机器人发言的续话，不主动加入群友讨论。"),
  prompts: z
    .object({
      observer: z.string().default("prompts/observer.md"),
      summarizer: z.string().default("prompts/summarizer.md"),
    })
    .default({ observer: "prompts/observer.md", summarizer: "prompts/summarizer.md" }),
  callback: z.object({ url: httpURL, tokenEnv: z.string().optional() }),
  satori: z.object({
    source: z.string().min(1),
    baseURL: httpURL,
    channels: z.array(z.string()).min(1).optional(),
    reconnectMs: positive.default(1000),
    heartbeatMs: positive.default(10_000),
  }),
  tuning: tuningSchema.default(defaultTuning),
});
export type Config = z.infer<typeof configSchema>;
export const appDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export async function loadConfig(path: string): Promise<Config> {
  return configSchema.parse(JSON.parse(await readFile(path, "utf8")));
}
export async function loadPrompt(path: string, root = appDirectory): Promise<string> {
  const text = (await readFile(resolve(root, path), "utf8")).trim();
  if (!text) throw new Error(`Prompt file is empty: ${path}`);
  return text;
}
export function secret(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable: ${name}`);
  return value;
}
export function resolveSatoriToken(): string {
  // 固定默认值供本机联调；独立 Koishi 和主 Agent 使用同一个值，重启不轮换。
  return process.env.SATORI_TOKEN || "kairos-local-token";
}
export function retryDelay(attempts: number, tuning: Tuning): number {
  return Math.min(tuning.retryMaxMs, tuning.retryMs * 2 ** Math.min(attempts, 10));
}
