import { appDirectory, secret } from "../../src/config.ts";
import { parseArguments } from "../../scripts/dependencies.mjs";
import { loadRuntimeConfig } from "./config.mjs";
import { startApplication } from "./runtime.mjs";
import { startObservationMonitor } from "./observations.mjs";
import { startSandboxCallback } from "./callback.mjs";
import { setTerminalTitle } from "./terminal.mjs";

let runtime;
let monitor;
let callback;
let starting;
let stopping;
function stop(code = 0) {
  return (stopping ??= (async () => {
    try {
      await starting?.catch(() => {});
      try {
        monitor?.stop();
      } finally {
        try {
          await runtime?.stop();
        } finally {
          await callback?.stop();
        }
      }
      process.exitCode = code;
    } catch (error) {
      console.error(`[Kairos] 关闭失败：${error.message}`);
      process.exitCode = 1;
    } finally {
      if (process.connected) process.disconnect();
    }
  })());
}

process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
process.once("disconnect", () => void stop());
process.on("message", (message) => {
  if (message?.type === "shutdown") void stop();
});

async function start() {
  const options = parseArguments(process.argv.slice(2), appDirectory);
  const { config, server } = await loadRuntimeConfig(options.configPath, options);
  if (options.sandbox && !options.externalCallback) {
    callback = await startSandboxCallback(config, {
      stdio: options.stdio || options.callbackStdio,
      token: secret(config.callback.tokenEnv),
      onExit: (error) => {
        console.error(`[Kairos] ${error.message} 正在停止沙盒。`);
        void stop(1);
      },
    });
    console.log(`[Kairos] 回调接收服务已就绪：${config.callback.url}`);
  }
  let showMessageEvents = !options.sandbox;
  const messageEvents = new Set([
    "batch.frozen",
    "observation.completed",
    "observation.retry",
    "notification.accepted",
    "notification.retry",
  ]);
  runtime = await startApplication(config, server, {
    ...options,
    log: (event, fields = {}) => {
      // 沙盒由五列消息监看显示这些状态，避免重复输出内部事件和重试次数。
      if (!showMessageEvents && messageEvents.has(event)) return;
      console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
    },
    onReload: (shared) => {
      process.send?.({ type: "shared", body: JSON.stringify(shared) });
      void stop(51);
    },
  });
  if (server) {
    console.log(`[Kairos] 控制台：http://${server.host}:${server.port}/`);
    if (options.sandbox) console.log(`[Kairos] 沙盒：http://${server.host}:${server.port}/sandbox`);
    else console.log("[Kairos] 可在插件市场安装平台适配器，再到插件配置填写平台凭证。");
  }
  console.log(`[Kairos] 配置：${options.configPath}`);
  console.log("[Kairos] 唤醒交给配置中的回调接收方，实际回复由主 Agent 处理。");
  if (options.sandbox) {
    try {
      monitor = startObservationMonitor(config.database);
    } catch (error) {
      showMessageEvents = true;
      console.error(`[Kairos] 无法启动消息判定监看：${error.message}`);
    }
    // 初始化插件时 npm 子进程可能改写共享控制台标题，启动完成后恢复服务名称。
    setTerminalTitle("Kairos Sandbox");
  }
}

starting = start();
try {
  await starting;
} catch (error) {
  console.error(`[Kairos] 启动失败：${error.message}`);
  starting = undefined;
  await stop(1);
}
