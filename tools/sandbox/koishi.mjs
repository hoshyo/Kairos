import { createRequire } from "node:module";
import { forwardSandboxReplies, preserveSandboxQuotes } from "./compatibility.mjs";

const require = createRequire(import.meta.url);
const { Context } = require("koishi");

function plugin(name) {
  const module = require(`@koishijs/plugin-${name}`);
  return module.default ?? module;
}

async function closeConsole(app) {
  const layer = app.console?.layer;
  if (!layer) return;
  const sockets = [...layer.clients];
  const closed = Promise.all(
    sockets.map((socket) => new Promise((resolve) => socket.once("close", resolve))),
  );
  layer.close();
  const timeout = setTimeout(() => sockets.forEach((socket) => socket.terminate()), 1000);
  try {
    await closed;
  } finally {
    clearTimeout(timeout);
  }
}

export async function startKoishi({ port, path, token }) {
  const app = new Context();
  const scopes = [];
  function use(name, config) {
    scopes.push(app.plugin(plugin(name), config));
  }
  async function stop() {
    // 先关闭网页连接，避免插件卸载触发的异步广播访问已释放的控制台服务。
    await closeConsole(app);
    // 先释放业务插件，再停根上下文，否则 HTTP 插件关闭时可能已找不到日志服务。
    for (const scope of scopes.reverse()) await scope.dispose();
    await app.stop();
  }
  try {
    forwardSandboxReplies(app);
    use("server", { host: "0.0.0.0", port, maxPort: port });
    // server-satori 需要 HTTP 服务；没有它，插件会等待依赖而不注册接口。
    use("http");
    use("console");
    use("database-memory");
    use("sandbox");
    use("server-satori", { path, token });
    await app.start();
    preserveSandboxQuotes(app);
    return { stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
