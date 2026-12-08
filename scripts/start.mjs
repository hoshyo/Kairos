import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkDependencies, parseArguments } from "./dependencies.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("用法：npm start -- [--sandbox | --external] [配置路径] [--koishi 插件配置路径]");
  console.log("安装命令：npm install；已有依赖可直接启动，也可手动逐个安装。");
  console.log("初始化配置：npm run setup，然后在 .env 中填写 KAIROS_MODEL_API_KEY。");
  console.log(
    "沙盒自动打开同一种终端的两个窗口；--stdio 在当前终端运行，--external-callback 使用已有接收方。",
  );
} else {
  let child;
  let desktop;
  let initializing;
  let stopping = false;
  let killTimer;
  let shared;

  function stop() {
    if (stopping) return;
    stopping = true;
    void initializing?.then(shutdown, () => {});
  }

  function shutdown() {
    if (desktop) {
      void desktop
        .stop()
        .catch((error) => {
          console.error(`[Kairos] 关闭失败：${error.message}`);
          process.exitCode = 1;
        })
        .finally(() => {
          if (process.connected) process.disconnect();
        });
      return;
    }
    if (!child?.connected) return;
    // IPC 关闭在 Windows 上也能等待 SQLite 和网络连接释放。
    child.send({ type: "shutdown" });
    killTimer ??= setTimeout(() => child?.kill("SIGKILL"), 15_000);
    killTimer.unref();
  }

  function launch() {
    checkDependencies(root);
    child = fork(new URL("../tools/runtime/worker.mjs", import.meta.url), args, {
      cwd: root,
      execArgv: ["--import", "tsx"],
      env: { ...process.env, ...(shared ? { KOISHI_SHARED: shared } : {}) },
      stdio: ["inherit", "inherit", "inherit", "ipc"],
    });
    child.on("message", (message) => {
      if (message?.type === "shared") shared = message.body;
    });
    child.on("error", (error) => {
      console.error(`[Kairos] 启动失败：${error.message}`);
      process.exitCode = 1;
    });
    child.on("exit", (code) => {
      clearTimeout(killTimer);
      if (!stopping && code === 51) {
        try {
          launch();
        } catch (error) {
          console.error(`[Kairos] 启动失败：${error.message}`);
          process.exitCode = 1;
          if (process.connected) process.disconnect();
        }
      } else {
        process.exitCode = code ?? 1;
        if (process.connected) process.disconnect();
      }
    });
  }

  async function initialize() {
    const options = parseArguments(args, root);
    checkDependencies(root);
    if (
      options.sandbox &&
      !options.stdio &&
      !options.callbackStdio &&
      !process.env.KAIROS_IN_TERMINAL
    ) {
      const { selectTerminal } = await import("../tools/runtime/terminal.mjs");
      const terminal = selectTerminal();
      if (terminal) {
        const { startSandboxTerminal } = await import("../tools/runtime/desktop.mjs");
        desktop = await startSandboxTerminal(args, root, terminal, (error, code) => {
          process.exitCode = code ?? 1;
          if (code !== 0) console.error(`[Kairos] ${error.message}`);
          if (process.connected) process.disconnect();
        });
        console.log("[Kairos] 沙盒正在独立终端中运行，按 Ctrl+C 可一起停止。");
        return;
      }
      args.push("--stdio");
      console.log("[Kairos] 未检测到可用桌面终端，改为在当前终端运行。");
    }
    launch();
  }

  try {
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    process.once("disconnect", stop);
    process.on("message", (message) => {
      if (message?.type === "shutdown") stop();
    });
    initializing = initialize();
    await initializing;
  } catch (error) {
    console.error(`[Kairos] 启动失败：${error.message}`);
    process.exitCode = 1;
  }
}
