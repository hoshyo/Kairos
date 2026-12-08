import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { configSchema } from "../../src/config.ts";
import { loadRuntimeConfig } from "../../tools/runtime/config.mjs";
import { configuration, environment, launch } from "./helpers.mjs";

test("Sandbox keeps formal config while requiring model and callback credentials", async (t) => {
  const f = await configuration(t);
  await f.save();
  const before = await readFile(f.path, "utf8");
  environment(t, f.env);
  const { config, server } = await loadRuntimeConfig(f.path);
  assert.deepEqual(config, configSchema.parse(f.config));
  assert.equal(server.port, Number(new URL(f.config.satori.baseURL).port));
  assert.equal(server.path, "/custom-satori");
  for (const [key, value] of Object.entries(f.env)) {
    delete process.env[key];
    await assert.rejects(() => loadRuntimeConfig(f.path), new RegExp(key));
    process.env[key] = value;
  }
  assert.equal(await readFile(f.path, "utf8"), before);
});

test("Satori uses SATORI_TOKEN or a stable default without changing config or environment", async (t) => {
  const f = await configuration(t);
  environment(t, { ...f.env, SATORI_TOKEN: undefined });
  await f.save();
  assert.equal((await loadRuntimeConfig(f.path)).server.token, "kairos-local-token");
  assert.equal((await loadRuntimeConfig(f.path)).server.token, "kairos-local-token");
  process.env.SATORI_TOKEN = "configured-gateway-token";
  assert.equal((await loadRuntimeConfig(f.path)).server.token, "configured-gateway-token");
  process.env.SATORI_TOKEN = "";
  assert.equal((await loadRuntimeConfig(f.path)).server.token, "kairos-local-token");

  process.env.SATORI_TOKEN = "configured-gateway-token";
  const beforeConfig = await readFile(f.path, "utf8");
  const beforeEnv = { ...process.env };
  assert.equal((await loadRuntimeConfig(f.path)).server.token, "configured-gateway-token");
  assert.deepEqual({ ...process.env }, beforeEnv);
  assert.equal(await readFile(f.path, "utf8"), beforeConfig);
});

test("Sandbox cannot silently redirect a configured remote platform to a local gateway", async (t) => {
  const f = await configuration(t);
  for (const url of [
    "https://platform.example/satori/v1",
    "http://127.0.0.1:5140/not-satori",
    "http://127.0.0.1:0/satori/v1",
  ]) {
    f.config.satori.baseURL = url;
    await f.save();
    await assert.rejects(() => loadRuntimeConfig(f.path), /本机 Satori|非零端口/);
  }
});

test("external mode keeps a remote gateway address and does not create a local server", async (t) => {
  const f = await configuration(t);
  environment(t, f.env);
  f.config.satori.baseURL = "https://platform.example/satori/v1";
  await f.save();
  const { config, server } = await loadRuntimeConfig(f.path, { external: true });
  assert.equal(config.satori.baseURL, f.config.satori.baseURL);
  assert.equal(server, undefined);
});

test("the command exits with an actionable error instead of starting a demo without config or credentials", async (t) => {
  const f = await configuration(t);
  const missing = launch(t, join(f.directory, "missing.json"));
  assert.equal(await missing.exited, 1, missing.output());
  assert.match(missing.output(), /找不到配置文件/);
  assert.match(missing.output(), /npm run setup/);
  await f.save();
  const noKey = launch(t, f.path, { ...f.env, KAIROS_TEST_OBSERVER_KEY: "" });
  assert.equal(await noKey.exited, 1, noKey.output());
  assert.match(noKey.output(), /Missing environment variable: KAIROS_TEST_OBSERVER_KEY/);
  assert.ok(!noKey.output().includes('"event":"service.started"'));
});
