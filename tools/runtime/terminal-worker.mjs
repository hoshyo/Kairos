import { fork } from "node:child_process";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { setTerminalTitle } from "./terminal.mjs";

const control = connect(process.argv[2]);
const lines = createInterface({ input: control });
let child;
let stopped;
let killTimer;
let stopping = false;
function send(message) {
  if (!control.destroyed) control.write(`${JSON.stringify(message)}\n`);
}
function stop() {
  if (stopping) return stopped;
  stopping = true;
  if (child?.connected) {
    child.send({ type: "shutdown" });
    killTimer = setTimeout(() => child.kill("SIGKILL"), 20_000);
    killTimer.unref();
  } else if (!child) control.end();
  return stopped;
}
control.once("connect", () => send({ type: "hello", pid: process.pid }));
control.once("error", (error) => {
  console.error(`[Kairos] 终端控制连接失败：${error.message}`);
  void stop();
});
control.once("close", () => void stop());
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
lines.on("line", (line) => {
  try {
    const message = JSON.parse(line);
    if (message.type === "stop") void stop();
    if (message.type !== "start" || child || stopping) return;
    setTerminalTitle(message.title);
    child = fork(message.script, message.args, {
      cwd: message.root,
      env: { ...process.env, ...message.env },
      execArgv: [],
      stdio: ["inherit", "inherit", "inherit", "ipc"],
    });
    child.once("spawn", () => send({ type: "ready" }));
    child.once("error", (error) => send({ type: "error", message: error.message }));
    stopped = new Promise((resolve) =>
      child.once("close", (code) => {
        clearTimeout(killTimer);
        send({ type: "exit", code: code ?? 1 });
        lines.close();
        control.end();
        process.exitCode = code ?? 1;
        resolve();
      }),
    );
  } catch (error) {
    send({ type: "error", message: error.message });
    void stop();
  }
});
