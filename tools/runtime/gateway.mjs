import { constants } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { appDirectory } from "../../src/config.ts";
import { configureSandboxBots, preserveSandboxQuotes } from "./sandbox-compatibility.mjs";

const require = createRequire(import.meta.url);
const NodeLoader = require("@koishijs/loader").default;
const { Loader } = require("@koishijs/loader");
const { Logger } = require("koishi");
const createScope = require("ns-require").default ?? require("ns-require");

async function closeConsole(app) {
  const layer = app?.console?.layer;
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

export async function startGateway(
  server,
  {
    sandbox = false,
    gatewayConfigPath = resolve(appDirectory, "koishi.config.json"),
    onReload = () => {},
  } = {},
) {
  let stopping;
  let closing = false;
  const scope = createScope({
    namespace: "koishi",
    prefix: "plugin",
    official: "koishijs",
    dirname: appDirectory,
  });
  class ProjectLoader extends NodeLoader {
    async migrate() {
      // 仅规范化插件配置 ID，跳过 NodeLoader 对 package.json 的旧工程迁移。
      return Loader.prototype.migrate.call(this);
    }
    async import(name) {
      this.cache[name] ??= scope.resolve(name);
      return require(this.cache[name]);
    }
    writeConfig(silent) {
      return closing ? Promise.resolve() : super.writeConfig(silent);
    }
    fullReload() {
      if (!closing) onReload(this.envData);
    }
    logUpdate(...args) {
      if (!closing) super.logUpdate(...args);
    }
  }
  const loader = new ProjectLoader();
  const logTarget = Logger.targets.at(-1);
  async function stop() {
    return (stopping ??= (async () => {
      closing = true;
      const app = loader.app;
      try {
        await closeConsole(app);
        async function disposePlugins(context) {
          const entries = Object.entries(context?.scope[Loader.kRecord] ?? {}).reverse();
          // 先释放分组里的适配器，再释放根级的 HTTP / Console 服务。
          for (const [key, fork] of entries.filter(([key]) => key.startsWith("group:"))) {
            await disposePlugins(fork.ctx);
            await fork.dispose();
          }
          for (const [key, fork] of entries.filter(([key]) => !key.startsWith("group:"))) {
            await fork.dispose();
          }
        }
        await disposePlugins(loader.entry);
        await app?.stop();
      } finally {
        const index = Logger.targets.indexOf(logTarget);
        if (index >= 0) Logger.targets.splice(index, 1);
      }
    })());
  }
  try {
    await mkdir(dirname(gatewayConfigPath), { recursive: true });
    try {
      await copyFile(
        resolve(appDirectory, "templates", "koishi.config.example.json"),
        gatewayConfigPath,
        constants.COPYFILE_EXCL,
      );
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    await loader.init(gatewayConfigPath);
    // 插件市场和模块解析都使用项目根目录，同一个 package.json / node_modules。
    loader.baseDir = appDirectory;
    loader.scope = scope;
    loader.envFiles = [];
    loader.params.runtime = { ...server, sandbox };
    await loader.readConfig(true);
    function validatePlugins(plugins) {
      for (const [key, config] of Object.entries(plugins ?? {})) {
        if (key.startsWith("~") || key.startsWith("$") || !loader.isTruthyLike(config?.$if))
          continue;
        const name = key.split(":", 1)[0];
        if (name === "group") validatePlugins(config);
        else {
          try {
            scope.resolve(name);
          } catch {
            throw new Error(
              `未安装已启用的 Koishi 插件：${name}。请在项目根目录安装该插件，或在 ${gatewayConfigPath} 中禁用它。`,
            );
          }
        }
      }
    }
    validatePlugins(loader.config.plugins);
    const app = await loader.createApp();
    if (sandbox) configureSandboxBots(app);
    await app.start();
    if (!app.console || !app["satori.server"])
      throw new Error(
        "Koishi 通用组件未就绪，请检查 server、http、console 和 server-satori 配置。",
      );
    if (
      app.server?.port !== server.port ||
      app["satori.server"].config.path !== server.path ||
      app["satori.server"].config.token !== server.token
    ) {
      throw new Error(
        "Koishi 监听端口、Satori 路径或令牌与 Kairos 不一致，请保留插件配置中的 runtime 表达式，并检查端口是否被占用。",
      );
    }
    if (sandbox) preserveSandboxQuotes(app);
    return { stop, app, loader };
  } catch (error) {
    await stop();
    throw error;
  }
}
