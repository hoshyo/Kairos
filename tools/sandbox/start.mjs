import { resolve } from "node:path";
import { appDirectory } from "../../src/config.ts";
import { loadSandboxConfig } from "./config.mjs";

let runtime;
let stopping;

function stop(code = 0) {
  return (stopping ??= (async () => {
    await runtime?.stop();
    process.exitCode = code;
  })());
}

async function start() {
  const configPath = resolve(appDirectory, process.argv[2] ?? "kairos.config.json");
  // 先按正式配置检查凭证和提示词，避免空配置也启动一个看似可用的沙盒。
  const { config, server } = await loadSandboxConfig(configPath);
  const { startSandbox } = await import("./runtime.mjs");
  runtime = await startSandbox(config, server);
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());

  console.log(`[Sandbox] 网页端口 ${server.port}，页面路径 /sandbox。`);
  console.log(`[Sandbox] 使用正式配置：${configPath}`);
  console.log(`[Sandbox] 观察模型：${config.observer.provider} / ${config.observer.model}`);
  console.log(`[Sandbox] 摘要模型：${config.summarizer.provider} / ${config.summarizer.model}`);
  console.log("[Sandbox] 唤醒交给配置中的回调接收方；网页不会自动生成回复。");
}

try {
  await start();
} catch (error) {
  console.error(`[Sandbox] 启动失败：${error.message}`);
  await stop(1);
}
