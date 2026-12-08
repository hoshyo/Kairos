import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { callbackAddress } from "./callback-server.mjs";
import { startManagedProcess } from "./managed-process.mjs";
import { selectTerminal } from "./terminal.mjs";

const worker = fileURLToPath(new URL("./callback-worker.mjs", import.meta.url));
const project = fileURLToPath(new URL("../../", import.meta.url));

export async function startSandboxCallback(
  config,
  { root = project, stdio = false, token, onExit = () => {} } = {},
) {
  callbackAddress(config.callback.url);
  const logPath = resolve(dirname(resolve(root, config.database)), "sandbox-callbacks.jsonl");
  const child = await startManagedProcess(worker, {
    root,
    terminal: stdio ? null : selectTerminal(),
    title: "Kairos Callback",
    payload: { url: config.callback.url, token, logPath },
    onExit,
    closedMessage: "回调接收终端已关闭。",
    errorMessage: (message) =>
      message.code === "EADDRINUSE"
        ? "回调端口已被占用；请停止占用程序、调整 callback.url，或添加 --external-callback 使用已有接收方。"
        : `回调接收服务启动失败：${message.message}`,
  });
  return { ...child, logPath };
}
