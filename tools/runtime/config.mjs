import { loadConfig, loadPrompt, resolveSatoriToken, secret } from "../../src/config.ts";

export function gatewayAddress(baseURL) {
  const url = new URL(baseURL);
  const pathname = url.pathname.replace(/\/+$/, "");
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !pathname.endsWith("/v1")
  ) {
    throw new Error(
      "本机网关需要本机 Satori 地址，例如 http://127.0.0.1:5140/satori/v1；连接已有远端网关请使用 npm run observer。",
    );
  }
  const port = Number(url.port || 80);
  if (port < 1) throw new Error("本机网关必须使用固定的非零端口。");
  return { host: url.hostname, port, path: pathname.slice(0, -3) || "/" };
}

export async function loadRuntimeConfig(path, { external = false } = {}) {
  let config;
  try {
    config = await loadConfig(path);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error(
        `找不到配置文件 ${path}。请先运行 npm run setup 初始化配置；如果指定了自定义路径，请确认文件已创建。`,
      );
    }
    throw error;
  }
  const server = external ? undefined : gatewayAddress(config.satori.baseURL);
  for (const name of new Set([
    config.observer.apiKeyEnv,
    config.summarizer.apiKeyEnv,
    config.callback.tokenEnv,
  ])) {
    secret(name);
  }
  await Promise.all([loadPrompt(config.prompts.observer), loadPrompt(config.prompts.summarizer)]);
  return { config, server: server && { ...server, token: resolveSatoriToken() } };
}
