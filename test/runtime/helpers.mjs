import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { appDirectory } from "../../src/config.ts";
import { loadRuntimeConfig } from "../../tools/runtime/config.mjs";

const cleanups = new WeakMap();

export function onCleanup(t, callback) {
  if (!cleanups.has(t)) {
    const callbacks = [];
    cleanups.set(t, callbacks);
    t.after(async () => {
      const errors = [];
      // 按资源创建的逆序释放，确保关闭服务和 SQLite 后才删除临时目录。
      for (const dispose of callbacks.reverse()) {
        try {
          await dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, "Sandbox test cleanup failed");
    });
  }
  cleanups.get(t).push(callback);
}

export function environment(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const old = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    onCleanup(t, () => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
}

export async function waitFor(check, describe, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (!check() && Date.now() < deadline) await delay(20);
  assert.ok(check(), typeof describe === "function" ? describe() : describe);
}

export async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

export async function unusedPort() {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

export async function configuration(t) {
  const directory = await mkdtemp(join(tmpdir(), "kairos-sandbox-test-"));
  onCleanup(t, () => rm(directory, { recursive: true, force: true }));
  // 控制台读取可控的本地市场索引和 npm 元数据，测试不访问外部 registry。
  const manifest = JSON.parse(await readFile(join(appDirectory, "package.json"), "utf8"));
  const catalog = { package: { name: "koishi-plugin-test-catalog", version: "1.0.0" } };
  const registryRequests = [];
  const registry = createServer((request, response) => {
    registryRequests.push(request.url);
    const name = decodeURIComponent(request.url.slice(1));
    const version = (manifest.dependencies[name] ?? "1.0.0").replace(/^[~^]/, "");
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify(
        request.url === "/index.json"
          ? { version: 1, objects: [catalog] }
          : { versions: { [version]: { name, version } } },
      ),
    );
  });
  const registryURL = `http://127.0.0.1:${await listen(registry)}`;
  onCleanup(t, () => {
    registry.closeAllConnections();
    return new Promise((resolve) => registry.close(resolve));
  });
  const gatewayConfigPath = join(directory, "koishi.config.json");
  const gatewayConfig = JSON.parse(
    await readFile(join(appDirectory, "templates", "koishi.config.example.json"), "utf8"),
  );
  gatewayConfig.plugins["market:base-market"] = {
    search: { endpoint: `${registryURL}/index.json` },
    registry: { endpoint: registryURL },
  };
  await writeFile(gatewayConfigPath, JSON.stringify(gatewayConfig));
  const provider = {
    provider: "openai-compatible",
    model: "configured-observer",
    baseURL: "http://127.0.0.1:1/model/v1",
    apiKeyEnv: "KAIROS_TEST_OBSERVER_KEY",
  };
  const config = {
    database: join(directory, "configured.sqlite"),
    tokenizer: "o200k_base",
    botName: "配置中的机器人",
    participation: "配置中的接话策略",
    observer: provider,
    summarizer: {
      ...provider,
      model: "configured-summarizer",
      apiKeyEnv: "KAIROS_TEST_SUMMARY_KEY",
    },
    callback: {
      url: `http://127.0.0.1:${await unusedPort()}/configured-wake`,
      tokenEnv: "KAIROS_TEST_CALLBACK_KEY",
    },
    satori: {
      source: "configured-source",
      baseURL: `http://127.0.0.1:${await unusedPort()}/custom-satori/v1`,
      channels: ["#"],
    },
    tuning: { observationTimeoutMs: 5000, retryMs: 10_000 },
  };
  const env = {
    KAIROS_TEST_OBSERVER_KEY: "observer-test-secret",
    KAIROS_TEST_SUMMARY_KEY: "summary-test-secret",
    KAIROS_TEST_CALLBACK_KEY: "callback-test-secret",
  };
  const path = join(directory, "config.json");
  return {
    config,
    env,
    path,
    directory,
    gatewayConfigPath,
    gatewayConfig,
    registryRequests,
    save: () => writeFile(path, JSON.stringify(config)),
  };
}

export async function launchInProcess(t, fixture, options = {}) {
  environment(t, fixture.env);
  const { config, server } = await loadRuntimeConfig(fixture.path);
  const { startApplication } = await import("../../tools/runtime/runtime.mjs");
  let output = "";
  const runtime = await startApplication(config, server, {
    sandbox: true,
    gatewayConfigPath: fixture.gatewayConfigPath,
    ...options,
    log: (event, fields = {}) => (output += `${JSON.stringify({ event, ...fields })}\n`),
  });
  onCleanup(t, () => runtime.stop());
  return { ...runtime, token: server.token, output: () => output };
}

export function launch(t, path, env = {}, args = ["--sandbox"]) {
  const callbackArgs =
    args.includes("--sandbox") && !args.includes("--stdio") && !args.includes("--callback-stdio")
      ? ["--stdio"]
      : [];
  const child = spawn(
    process.execPath,
    [
      "scripts/start.mjs",
      ...args,
      ...callbackArgs,
      path,
      "--koishi",
      join(dirname(path), "koishi.config.json"),
    ],
    {
      cwd: appDirectory,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exited = once(child, "close").then(([code]) => code);
  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) return exited;
    if (child.connected) child.send({ type: "shutdown" });
    const kill = setTimeout(() => child.kill("SIGKILL"), 18_000);
    try {
      return await exited;
    } finally {
      clearTimeout(kill);
    }
  }
  onCleanup(t, stop);
  return { child, exited, stop, output: () => output };
}

export async function connectConsole(t, config, describe) {
  const origin = new URL(config.satori.baseURL).origin.replace("http:", "ws:");
  const socket = new WebSocket(`${origin}/status`);
  onCleanup(t, () => socket.terminate());
  const frames = [];
  socket.on("message", (raw) => frames.push(JSON.parse(String(raw))));
  await once(socket, "open");
  let nextId = 0;
  return {
    socket,
    frames,
    data: (key) =>
      frames.findLast((frame) => frame.type === "data" && frame.body.key === key)?.body.value,
    async rpc(type, ...args) {
      const id = ++nextId;
      socket.send(JSON.stringify({ type, args, id }));
      await waitFor(
        () => frames.some((frame) => frame.type === "response" && frame.body.id === id),
        describe,
      );
      const response = frames.find(
        (frame) => frame.type === "response" && frame.body.id === id,
      ).body;
      assert.equal(response.error, undefined, response.error);
      return response.value;
    },
  };
}
