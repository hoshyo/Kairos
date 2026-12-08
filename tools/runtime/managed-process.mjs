import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { launchInTerminal } from "./terminal.mjs";

export async function startManagedProcess(
  worker,
  {
    root,
    terminal = null,
    title,
    payload,
    onExit = () => {},
    closedMessage = `${title} 已退出。`,
    errorMessage = (message) => message.message,
    stopTimeoutMs = 5000,
  },
) {
  const name = `kairos-process-${process.pid}-${randomUUID()}`;
  const pipe =
    process.platform === "win32" ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
  const ready = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  void ready.promise.catch(() => {});
  let control;
  let receiverPid;
  let timer;
  let stopping;
  let started = false;
  let exited = false;
  let reported = false;
  let exitCode;
  let launcherError = "";

  function failure(error) {
    if (stopping || reported) return;
    reported = true;
    if (!started) ready.reject(error);
    else onExit(error, exitCode);
  }

  const server = createServer((socket) => {
    if (control) return socket.destroy();
    control = socket;
    server.close();
    const lines = createInterface({ input: socket });
    lines.on("line", (line) => {
      try {
        const message = JSON.parse(line);
        if (message.type === "hello") {
          receiverPid = message.pid;
          socket.write(`${JSON.stringify({ ...payload, type: "start", title })}\n`);
        } else if (message.type === "ready") ready.resolve();
        else if (message.type === "exit") exitCode = message.code;
        else if (message.type === "error") failure(new Error(errorMessage(message)));
      } catch (error) {
        failure(error);
      }
    });
    socket.on("error", failure);
    socket.once("close", () => {
      exited = true;
      lines.close();
      disconnected.resolve();
      failure(new Error(closedMessage));
    });
  });

  function stop() {
    return (stopping ??= (async () => {
      clearTimeout(timer);
      if (server.listening) server.close();
      if (control && !control.destroyed) {
        control.write('{"type":"stop"}\n');
        let deadline;
        await Promise.race([
          disconnected.promise,
          new Promise((resolve) => {
            deadline = setTimeout(resolve, stopTimeoutMs);
          }),
        ]);
        clearTimeout(deadline);
        if (!exited && receiverPid) {
          try {
            process.kill(receiverPid);
          } catch (error) {
            if (error.code !== "ESRCH") throw error;
          }
        }
        control.destroy();
      }
    })());
  }

  try {
    server.listen(pipe);
    await once(server, "listening");
    server.on("error", failure);
    timer = setTimeout(
      () => failure(new Error(`${title} 启动超时；无桌面环境可使用 --stdio。`)),
      15_000,
    );
    const launcher = launchInTerminal(terminal, {
      file: process.execPath,
      args: [worker, pipe],
      cwd: root,
      title,
    });
    launcher.stderr?.on("data", (chunk) => {
      launcherError += chunk;
    });
    launcher.once("error", failure);
    launcher.once("exit", (code) => {
      // GUI 启动器可以先退出，真实服务由控制连接管理。
      if (code && !control)
        failure(new Error(`无法打开 ${title}：${launcherError || `退出码 ${code}`}`));
    });
    await ready.promise;
    clearTimeout(timer);
    started = true;
    return { stop, pid: receiverPid };
  } catch (error) {
    await stop();
    throw error;
  }
}
