import { connect } from "node:net";
import { createInterface } from "node:readline";
import { startCallbackServer } from "./callback-server.mjs";
import { setTerminalTitle } from "./terminal.mjs";

const control = connect(process.argv[2]);
const lines = createInterface({ input: control });
let service;
let starting;
let stopping;

function send(message) {
  if (!control.destroyed) control.write(`${JSON.stringify(message)}\n`);
}

function stop() {
  return (stopping ??= (async () => {
    try {
      await starting?.catch(() => {});
      await service?.stop();
    } finally {
      lines.close();
      control.end();
    }
  })());
}

control.once("connect", () => send({ type: "hello", pid: process.pid }));
control.once("error", (error) => {
  if (!stopping) console.error(`[Kairos Callback] 控制连接失败：${error.message}`);
  process.exitCode = 1;
  void stop();
});
// 主进程退出或控制台被关闭时，不遗留监听端口的孤儿进程。
control.once("close", () => void stop());
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
lines.on("line", (line) => {
  try {
    const message = JSON.parse(line);
    if (message.type === "stop") void stop();
    if (message.type !== "start" || starting || stopping) return;
    setTerminalTitle(message.title);
    starting = (async () => {
      service = await startCallbackServer(message);
      send({ type: "ready" });
    })();
    void starting.catch((error) => {
      send({ type: "error", message: error.message, code: error.code });
      process.exitCode = 1;
      void stop();
    });
  } catch (error) {
    send({ type: "error", message: error.message });
    process.exitCode = 1;
    void stop();
  }
});
