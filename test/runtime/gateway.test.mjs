import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { appDirectory } from "../../src/config.ts";
import {
  configuration,
  connectConsole,
  launch,
  launchInProcess,
  onCleanup,
  waitFor,
} from "./helpers.mjs";

test(
  "normal mode shares the root packages and persists real console plugin changes",
  { timeout: 20_000 },
  async (t) => {
    const f = await configuration(t);
    await f.save();
    const manifest = await readFile(join(appDirectory, "package.json"), "utf8");
    const lock = await readFile(join(appDirectory, "package-lock.json"), "utf8");
    const runtime = await launchInProcess(t, f, { sandbox: false });
    await waitFor(() => runtime.output().includes('"event":"satori.ready"'), runtime.output);
    const { app } = runtime.gateway;
    assert.equal(app.baseDir, appDirectory);
    assert.equal(app.installer.cwd, appDirectory);
    assert.ok(app.console.listeners["market/install"]);
    assert.ok(app.console.listeners["manager/reload"]);
    assert.equal(app.console.listeners["sandbox/send-message"], undefined);
    assert.equal(app.database, undefined);
    const client = await connectConsole(t, f.config, runtime.output);
    await waitFor(
      () =>
        client.data("market")?.total === 1 &&
        client.data("dependencies")?.koishi &&
        client.data("packages")?.["@koishijs/plugin-config"],
      runtime.output,
    );
    assert.ok(client.data("market").data["koishi-plugin-test-catalog"]);
    assert.ok(client.data("dependencies")["@koishijs/plugin-sandbox"].resolved);
    assert.equal(client.data("config").plugins["group:simulation"], undefined);
    assert.ok(f.registryRequests.includes("/index.json"));

    // 用户逐个安装好的插件能直接从网页启用，不需要再执行批量安装。
    await client.rpc("manager/reload", "platforms", "database-memory:manual-db", {});
    await waitFor(() => !!app.database, "memory database should become available");
    const saved = await readFile(f.gatewayConfigPath, "utf8");
    assert.deepEqual(JSON.parse(saved).plugins["group:platforms"]["database-memory:manual-db"], {});
    await runtime.stop();
    assert.equal(
      await readFile(f.gatewayConfigPath, "utf8"),
      saved,
      "shutdown must not disable plugins in saved config",
    );
    const restarted = await launchInProcess(t, f, { sandbox: false });
    assert.ok(restarted.gateway.app.database, "enabled plugins survive restart");
    assert.equal(restarted.gateway.app.console.listeners["sandbox/send-message"], undefined);
    await restarted.stop();
    const simulated = await launchInProcess(t, f, { sandbox: true });
    assert.ok(simulated.gateway.app.console.listeners["sandbox/send-message"]);
    const simulatedConfig = await simulated.gateway.app.console.services.config.get();
    assert.equal(simulatedConfig.plugins["group:platforms"], undefined);
    assert.ok(simulatedConfig.plugins["group:simulation"]);
    await simulated.stop();
    assert.equal(await readFile(join(appDirectory, "package.json"), "utf8"), manifest);
    assert.equal(await readFile(join(appDirectory, "package-lock.json"), "utf8"), lock);
  },
);

test(
  "the unified command reloads the worker and releases Windows resources before restarting",
  { timeout: 25_000 },
  async (t) => {
    const f = await configuration(t);
    await f.save();
    const runtime = launch(t, f.path, f.env, []);
    await waitFor(() => runtime.output().includes('"event":"satori.ready"'), runtime.output);
    const client = await connectConsole(t, f.config, runtime.output);
    await waitFor(() => client.data("dependencies") && client.data("market"), runtime.output);
    await client.rpc("manager/app-reload", { nickname: ["persisted-runtime-name"] });
    await waitFor(
      () => (runtime.output().match(/"event":"satori.ready"/g) ?? []).length === 2,
      runtime.output,
    );
    assert.equal(runtime.child.exitCode, null, runtime.output());
    const reconnected = await connectConsole(t, f.config, runtime.output);
    await waitFor(
      () =>
        reconnected.data("config")?.nickname?.[0] === "persisted-runtime-name" &&
        reconnected.data("dependencies") &&
        reconnected.data("market"),
      runtime.output,
    );
    assert.equal(await runtime.stop(), 0, runtime.output());
    assert.equal(runtime.output().match(/"event":"service.stopped"/g)?.length, 2);
    assert.doesNotMatch(runtime.output(), /TypeError|启动失败|关闭失败/);
    assert.doesNotMatch(runtime.output(), /消息判定监看/);
    assert.doesNotMatch(runtime.output(), /Kairos Callback|回调接收服务已就绪/);
  },
);

test(
  "sandbox automatically watches its configured database and closes the monitor on reload and shutdown",
  { timeout: 25_000 },
  async (t) => {
    const f = await configuration(t);
    f.config.tuning.retryMs = 100;
    f.config.tuning.retryMaxMs = 100;
    await f.save();
    const runtime = launch(t, f.path, f.env);
    await waitFor(() => runtime.output().includes("消息判定监看已启动"), runtime.output);
    assert.ok(
      runtime.output().indexOf("回调接收服务已就绪") <
        runtime.output().indexOf('"event":"service.started"'),
    );
    const notification = {
      delivery_id: "callback-test",
      conversation_id: "sandbox",
      observation_window_end_message_id: "test",
    };
    const receipt = await fetch(f.config.callback.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${f.env.KAIROS_TEST_CALLBACK_KEY}`,
      },
      body: JSON.stringify(notification),
    });
    assert.equal(receipt.status, 202);
    await receipt.body.cancel();
    const [request] = (await readFile(join(f.directory, "sandbox-callbacks.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.deepEqual(request.body, notification);
    const client = await connectConsole(t, f.config, runtime.output);
    await client.rpc(
      "sandbox/send-message",
      "sandbox:monitor-test",
      "Alice",
      "#",
      "判定监看测试消息",
    );
    await waitFor(
      () =>
        runtime.output().includes("判定监看测试消息") &&
        runtime.output().includes("判断失败，等待重试"),
      runtime.output,
    );
    const db = new DatabaseSync(f.config.database, { readOnly: true });
    onCleanup(t, () => db.close());
    await waitFor(
      () =>
        Number(
          db.prepare("SELECT json_extract(data, '$.attempts') AS attempts FROM batches").get()
            ?.attempts,
        ) >= 3,
      runtime.output,
    );
    const displayed = runtime.output().match(/判定监看测试消息/g).length;
    await delay(1100);
    assert.equal(runtime.output().match(/判定监看测试消息/g).length, displayed);
    assert.doesNotMatch(
      runtime.output(),
      /"event":"(?:batch.frozen|observation.retry|observation.completed)"|最近 20|消息ID/,
    );
    await waitFor(() => client.data("dependencies") && client.data("market"), runtime.output);
    await client.rpc("manager/app-reload", { nickname: ["monitor-reload"] });
    await waitFor(
      () => (runtime.output().match(/消息判定监看已启动/g) ?? []).length === 2,
      runtime.output,
    );
    assert.equal(await runtime.stop(), 0, runtime.output());
    assert.equal(runtime.output().match(/消息判定监看已停止/g)?.length, 2);
    assert.equal(runtime.output().match(/"event":"service.stopped"/g)?.length, 2);
    assert.equal(runtime.output().match(/\[Kairos Callback\] 正在监听/g)?.length, 2);
    assert.equal(runtime.output().match(/\[Kairos Callback\] 接收服务已停止/g)?.length, 2);
    await assert.rejects(() => fetch(f.config.callback.url));
    assert.ok(!runtime.output().includes(f.env.KAIROS_TEST_CALLBACK_KEY));
    assert.ok(
      runtime.output().indexOf("消息判定监看已停止") <
        runtime.output().indexOf('"event":"service.stopped"'),
    );
    assert.doesNotMatch(runtime.output(), /无法启动消息判定监看|消息判定监看失败|关闭失败/);
  },
);

test(
  "missing enabled plugins fail clearly without changing dependency files",
  { timeout: 15_000 },
  async (t) => {
    const f = await configuration(t);
    await f.save();
    f.gatewayConfig.plugins["missing-platform-for-test:missing"] = {};
    await writeFile(f.gatewayConfigPath, JSON.stringify(f.gatewayConfig));
    const runtime = launch(t, f.path, f.env, []);
    assert.equal(await runtime.exited, 1, runtime.output());
    assert.match(runtime.output(), /未安装已启用的 Koishi 插件：missing-platform-for-test/);
    assert.doesNotMatch(runtime.output(), /"event":"service.started"/);
  },
);
