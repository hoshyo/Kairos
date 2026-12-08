import { fileURLToPath } from "node:url";
import { startManagedProcess } from "./managed-process.mjs";

export function startSandboxTerminal(args, root, terminal, onExit) {
  return startManagedProcess(fileURLToPath(new URL("./terminal-worker.mjs", import.meta.url)), {
    root,
    terminal,
    title: "Kairos Sandbox",
    onExit,
    stopTimeoutMs: 25_000,
    payload: {
      root,
      script: fileURLToPath(new URL("../../scripts/start.mjs", import.meta.url)),
      args,
      // 桌面终端不一定继承调用者环境，通过本机控制连接传递，不写入命令行。
      env: { ...process.env, KAIROS_IN_TERMINAL: "1", KAIROS_TERMINAL: JSON.stringify(terminal) },
    },
  });
}
