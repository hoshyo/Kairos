import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { appDirectory } from "../../../src/config.ts";
import { loadSandboxConfig } from "../config.mjs";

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
    callback: { url: "http://127.0.0.1:1/configured-wake", tokenEnv: "KAIROS_TEST_CALLBACK_KEY" },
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
    save: () => writeFile(path, JSON.stringify(config)),
  };
}

export async function launchInProcess(t, fixture) {
  environment(t, fixture.env);
  const { config, server } = await loadSandboxConfig(fixture.path);
  const { startSandbox } = await import("../runtime.mjs");
  let output = "";
  const runtime = await startSandbox(config, server, {
    log: (event, fields = {}) => (output += `${JSON.stringify({ event, ...fields })}\n`),
  });
  onCleanup(t, () => runtime.stop());
  return { ...runtime, token: server.token, output: () => output };
}

export function launch(t, path, env = {}) {
  const child = spawn(process.execPath, ["--import", "tsx", "tools/sandbox/start.mjs", path], {
    cwd: appDirectory,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exited = once(child, "close").then(([code]) => code);
  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) return exited;
    child.kill("SIGTERM");
    const kill = setTimeout(() => child.kill("SIGKILL"), 7000);
    try {
      return await exited;
    } finally {
      clearTimeout(kill);
    }
  }
  onCleanup(t, stop);
  return { child, exited, stop, output: () => output };
}
