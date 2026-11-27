import { loadConfig, loadPrompt, resolveSatoriToken, secret } from "../../src/config.ts";

function gatewayAddress(baseURL) {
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
      "Sandbox 需要本机 Satori 地址，例如 satori.baseURL=http://127.0.0.1:5140/satori/v1；不会自动改写正式配置。",
    );
  }
  const port = Number(url.port || 80);
  if (port < 1) throw new Error("Sandbox 的 satori.baseURL 必须使用固定的非零端口。");
  return { port, path: pathname.slice(0, -3) || "/" };
}

export async function loadSandboxConfig(path) {
  let config;
  try {
    config = await loadConfig(path);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error(
        `找不到配置文件 ${path}。请从 kairos.config.example.json 创建配置，并填写模型和回调；Sandbox 不提供模拟模型。`,
      );
    }
    throw error;
  }
  const server = gatewayAddress(config.satori.baseURL);
  for (const name of new Set([
    config.observer.apiKeyEnv,
    config.summarizer.apiKeyEnv,
    config.callback.tokenEnv,
  ])) {
    secret(name);
  }
  await Promise.all([loadPrompt(config.prompts.observer), loadPrompt(config.prompts.summarizer)]);
  return { config, server: { ...server, token: resolveSatoriToken() } };
}
