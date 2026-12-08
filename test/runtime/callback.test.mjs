import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { startCallbackServer, callbackAddress } from "../../tools/runtime/callback-server.mjs";
import { startSandboxCallback } from "../../tools/runtime/callback.mjs";
import { configuration, launch, onCleanup, waitFor } from "./helpers.mjs";

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

test("the callback receiver records methods, paths and bodies before acknowledging the configured route", async (t) => {
  const f = await configuration(t);
  const logPath = join(f.directory, "requests.jsonl");
  const output = [];
  const receiver = await startCallbackServer({
    url: f.config.callback.url,
    token: f.env.KAIROS_TEST_CALLBACK_KEY,
    logPath,
    output: { log: (line) => output.push(line), error: (line) => output.push(line) },
  });
  onCleanup(t, () => receiver.stop());
  const payload = {
    delivery_id: "one",
    conversation_id: "group",
    observation_window_end_message_id: "last",
  };
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${f.env.KAIROS_TEST_CALLBACK_KEY}`,
  };
  const accepted = await fetch(f.config.callback.url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), { accepted: true });
  const saved = JSON.parse((await readFile(logPath, "utf8")).trim());
  assert.deepEqual(saved.body, payload);
  assert.equal(saved.method, "POST");
  assert.equal(saved.path, "/configured-wake");
  assert.match(output.join("\n"), /POST \/configured-wake → 202/);
  assert.match(output.join("\n"), /"delivery_id": "one"/);
  for (const [url, options, status] of [
    [f.config.callback.url, { method: "GET" }, 405],
    [f.config.callback.url, { method: "POST", body: "without authentication" }, 401],
    [
      new URL("/wrong", f.config.callback.url),
      { method: "POST", headers, body: "wrong path" },
      404,
    ],
    [
      f.config.callback.url,
      { method: "POST", headers: { ...headers, "Content-Type": "text/plain" }, body: "plain body" },
      202,
    ],
  ]) {
    const response = await fetch(url, options);
    assert.equal(response.status, status);
    await response.body.cancel();
  }
  const records = (await readFile(logPath, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(
    records.map((record) => record.status),
    [202, 405, 401, 404, 202],
  );
  assert.equal(records.at(-1).body, "plain body");
  assert.ok(!output.join("\n").includes(f.env.KAIROS_TEST_CALLBACK_KEY));
  assert.ok(!JSON.stringify(records).includes(f.env.KAIROS_TEST_CALLBACK_KEY));
  await receiver.stop();
  await receiver.stop();
  await assert.rejects(() => fetch(f.config.callback.url));
  for (const url of [
    "https://localhost/wake",
    "http://remote.example/wake",
    "http://127.0.0.1:0/wake",
    "http://user:password@localhost/wake",
  ]) {
    assert.throws(() => callbackAddress(url), /本机 HTTP/);
  }
});

test("the separate callback process stops with its owner and reports a closed receiver", async (t) => {
  const f = await configuration(t);
  const errors = [];
  const options = { root: f.directory, stdio: true, onExit: (error) => errors.push(error) };
  const receiver = await startSandboxCallback(f.config, options);
  onCleanup(t, () => receiver.stop());
  assert.ok(alive(receiver.pid));
  await receiver.stop();
  await receiver.stop();
  await waitFor(() => !alive(receiver.pid), "the callback child should exit after shutdown");
  await assert.rejects(() => fetch(f.config.callback.url));
  assert.deepEqual(errors, []);
  const restarted = await startSandboxCallback(f.config, options);
  onCleanup(t, () => restarted.stop());
  process.kill(restarted.pid);
  await waitFor(() => errors.length > 0, "closing the receiver should notify its owner");
  assert.match(errors[0].message, /回调接收终端已关闭/);
});

test("a callback process also releases its port when its parent is killed", async (t) => {
  const f = await configuration(t);
  const launcher = join(f.directory, "parent.mjs");
  await writeFile(
    launcher,
    `
    import { startSandboxCallback } from ${JSON.stringify(new URL("../../tools/runtime/callback.mjs", import.meta.url).href)};
    const receiver = await startSandboxCallback(${JSON.stringify(f.config)}, { stdio: true });
    console.log('CALLBACK_PID=' + receiver.pid);
  `,
  );
  const parent = spawn(process.execPath, [launcher], { stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(parent, "exit");
  let output = "";
  parent.stdout.on("data", (chunk) => {
    output += chunk;
  });
  parent.stderr.on("data", (chunk) => {
    output += chunk;
  });
  onCleanup(t, async () => {
    parent.kill();
    await exited;
  });
  await waitFor(
    () => /CALLBACK_PID=\d+/.test(output),
    () => output,
  );
  const pid = Number(output.match(/CALLBACK_PID=(\d+)/)[1]);
  parent.kill();
  await exited;
  await waitFor(
    () => !alive(pid),
    () => output,
  );
  await assert.rejects(() => fetch(f.config.callback.url));
});

test(
  "an occupied callback port fails clearly and external-callback leaves the existing service intact",
  { timeout: 20_000 },
  async (t) => {
    const f = await configuration(t);
    await f.save();
    const receiver = await startCallbackServer({
      url: f.config.callback.url,
      logPath: join(f.directory, "external.jsonl"),
      output: { log() {}, error() {} },
    });
    onCleanup(t, () => receiver.stop());
    const occupied = launch(t, f.path, f.env);
    assert.equal(await occupied.exited, 1, occupied.output());
    assert.match(occupied.output(), /回调端口已被占用/);
    assert.doesNotMatch(occupied.output(), /"event":"service.started"/);
    const external = launch(t, f.path, f.env, ["--sandbox", "--external-callback"]);
    await waitFor(() => external.output().includes('"event":"satori.ready"'), external.output);
    assert.doesNotMatch(external.output(), /Kairos Callback|回调接收服务已就绪/);
    assert.equal(await external.stop(), 0, external.output());
    const stillRunning = await fetch(f.config.callback.url, {
      method: "POST",
      body: "still available",
    });
    assert.equal(stillRunning.status, 202);
    await stillRunning.body.cancel();
  },
);
