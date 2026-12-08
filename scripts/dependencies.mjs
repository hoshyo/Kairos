import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, resolve } from "node:path";

export function checkDependencies(root) {
  const manifest = resolve(root, "package.json");
  const require = createRequire(manifest);
  const { dependencies = {} } = JSON.parse(readFileSync(manifest, "utf8"));
  const missing = Object.keys(dependencies).filter((name) => {
    try {
      require.resolve(name);
      return false;
    } catch {
      return true;
    }
  });
  if (missing.length) {
    throw new Error(
      `缺少运行依赖：${missing.join(", ")}。\n可执行 npm install，或按 package.json 逐个安装。启动命令不会自动安装依赖。`,
    );
  }
}

export function parseArguments(args, root) {
  let sandbox = false;
  let external = false;
  let externalCallback = false;
  let callbackStdio = false;
  let stdio = false;
  let configPath;
  let gatewayConfigPath = resolve(root, "koishi.config.json");
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === "--sandbox") sandbox = true;
    else if (argument === "--external") external = true;
    else if (argument === "--external-callback") externalCallback = true;
    else if (argument === "--callback-stdio") callbackStdio = true;
    else if (argument === "--stdio") stdio = true;
    else if (argument === "--koishi") {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new Error("--koishi 后需要配置文件路径。");
      gatewayConfigPath = resolve(root, value);
    } else if (!argument.startsWith("-") && !configPath) configPath = resolve(root, argument);
    else throw new Error(`未知启动参数：${argument}`);
  }
  if (sandbox && external) throw new Error("--sandbox 与 --external 不能同时使用。");
  if ((externalCallback || callbackStdio || stdio) && !sandbox)
    throw new Error("沙盒终端与回调接收选项只能与 --sandbox 一起使用。");
  if (externalCallback && callbackStdio)
    throw new Error("--external-callback 与 --callback-stdio 不能同时使用。");
  if (![".json", ".yaml", ".yml"].includes(extname(gatewayConfigPath)))
    throw new Error("Koishi 插件配置需使用可保存的 .json、.yaml 或 .yml 文件。");
  return {
    sandbox,
    external,
    externalCallback,
    callbackStdio,
    stdio,
    configPath: configPath ?? resolve(root, "kairos.config.json"),
    gatewayConfigPath,
  };
}
