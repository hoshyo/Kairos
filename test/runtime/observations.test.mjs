import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { appDirectory, configSchema } from "../../src/config.ts";
import { Database } from "../../src/storage/database.ts";
import { startObservationMonitor } from "../../tools/runtime/observations.mjs";
import { onCleanup, waitFor } from "./helpers.mjs";

test("the standalone monitor uses the project default database when config omits its path", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "kairos-monitor-default-test-"));
  onCleanup(t, () => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "scripts"));
  await mkdir(join(directory, "tools/runtime"), { recursive: true });
  for (const file of ["scripts/show-observations.mjs", "tools/runtime/observations.mjs"]) {
    await copyFile(join(appDirectory, file), join(directory, file));
  }
  const database = join(directory, configSchema.shape.database.parse(undefined));
  const db = new Database(database);
  onCleanup(t, () => db.close());
  db.sql
    .prepare(
      `INSERT INTO messages (conversation_id, message_id, received_at, alias, data, status)
       VALUES ('test-channel', 'default-path', 1000, 'Alice', ?, 'observed')`,
    )
    .run(JSON.stringify({ sender_id: "Alice", content: { text: "default database message" } }));
  await writeFile(join(directory, "kairos.config.json"), "{}\n");

  const snapshot = spawnSync(process.execPath, [join(directory, "scripts/show-observations.mjs")], {
    // 默认路径按项目目录解析，不能因调用者所在目录不同而读取另一个数据库。
    cwd: tmpdir(),
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(snapshot.status, 0, snapshot.error?.message ?? snapshot.stderr);
  assert.match(snapshot.stdout, /Alice \| default database message \| skip \| —/);
});

test("the read-only monitor appends only changed messages without a history limit or retry noise", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "kairos-monitor-test-"));
  onCleanup(t, () => rm(directory, { recursive: true, force: true }));
  const database = join(directory, "observations.sqlite");
  const db = new Database(database);
  onCleanup(t, () => db.close());
  const addMessage = db.sql.prepare(`INSERT INTO messages
    (conversation_id, message_id, received_at, alias, data, status, delivery_id)
    VALUES ('test-channel', ?, 1000, 'Alice', ?, ?, ?)`);
  for (const [id, status, delivery] of [
    ["waiting", "pending", null],
    ["skip", "observed", null],
    ["wake", "observed", "wake-note"],
    ["direct", "direct", "direct-note"],
    ["background", "background", null],
    ["retry", "pending", null],
    ["quote", "observed", null],
  ]) {
    addMessage.run(
      id,
      JSON.stringify({
        sender_id: "Alice",
        content: { text: `message-${id}` },
        ...(id === "quote" ? { reply_to: { message_id: "unresolved" } } : {}),
      }),
      status,
      delivery,
    );
  }
  db.sql.exec(`
    INSERT INTO deliveries(id, payload, state, attempts, due_at, error) VALUES
      ('wake-note', '{}', 'pending', 2, 0, 'fetch failed'),
      ('direct-note', '{}', 'confirmed', 0, 0, NULL);
    INSERT INTO batches(id, conversation_id, data, state, due_at, action, error) VALUES
      ('batch-wake', 'test-channel', '{}', 'done', 0, 'wake', NULL),
      ('batch-retry', 'test-channel', '{}', 'pending', 0, NULL, 'APICallError');
    INSERT INTO parts(message_sequence, fragment, state, batch_id)
      SELECT sequence, '{}', 'done', 'batch-wake' FROM messages WHERE message_id = 'wake';
    INSERT INTO parts(message_sequence, fragment, state, batch_id)
      SELECT sequence, '{}', 'batched', 'batch-retry' FROM messages WHERE message_id = 'retry';
  `);
  const logs = [];
  const errors = [];
  const monitor = startObservationMonitor(database, {
    intervalMs: 20,
    output: {
      log: (message) => logs.push(message),
      error: (message) => errors.push(message),
    },
  });
  onCleanup(t, () => monitor.stop());
  const entries = () => logs.filter((line) => line.includes(" | Alice | "));
  const rows = Object.fromEntries(
    entries().map((line) => {
      const columns = line.split(" | ");
      assert.equal(columns.length, 5);
      return [columns[2], { 判定: columns[3], 通知: columns[4] }];
    }),
  );
  assert.equal(rows["message-waiting"].判定, "等待判断");
  assert.equal(rows["message-skip"].判定, "skip");
  assert.equal(rows["message-wake"].判定, "wake（整批）");
  assert.equal(rows["message-wake"].通知, "投递失败，等待重试");
  assert.equal(rows["message-direct"].判定, "直接触发");
  assert.equal(rows["message-direct"].通知, "已送达");
  assert.equal(rows["message-background"].判定, "背景消息");
  assert.equal(rows["message-retry"].判定, "判断失败，等待重试");
  assert.doesNotMatch(logs.join("\n"), /最近 20|消息ID|batch-wake|wake-note|投递重试 \d/);

  const beforeRetry = logs.length;
  db.sql.exec(
    "UPDATE deliveries SET attempts = 5, error = 'Callback timed out' WHERE id = 'wake-note'",
  );
  db.sql.exec("UPDATE batches SET error = 'TimeoutError' WHERE id = 'batch-retry'");
  await delay(80);
  assert.equal(logs.length, beforeRetry, "retries must not reprint messages or headers");

  for (let index = 0; index < 25; index++) {
    addMessage.run(
      `new-${index}`,
      JSON.stringify({ sender_id: "Alice", content: { text: `new-${index}` } }),
      "observed",
      null,
    );
  }
  await waitFor(() => entries().length === 32, "all new messages should be appended");
  assert.deepEqual(
    entries()
      .slice(7)
      .map((line) => line.split(" | ")[2]),
    Array.from({ length: 25 }, (_, index) => `new-${index}`),
  );

  db.sql.exec("UPDATE messages SET status = 'observed' WHERE message_id = 'waiting'");
  db.sql.exec("UPDATE deliveries SET state = 'confirmed', error = NULL WHERE id = 'wake-note'");
  db.sql.exec(
    "UPDATE messages SET status = 'direct', delivery_id = 'direct-note' WHERE message_id = 'quote'",
  );
  await waitFor(
    () => entries().length === 35,
    "old pending messages and unresolved quotes should still receive updates after 25 new messages",
  );
  assert.match(entries().at(-3), /message-waiting \| skip \| —$/);
  assert.match(entries().at(-2), /message-wake \| wake（整批） \| 已送达$/);
  assert.match(entries().at(-1), /message-quote \| 直接触发 \| 已送达$/);
  assert.equal(logs.filter((line) => line.startsWith("时间（北京时间）")).length, 1);
  monitor.stop();
  monitor.stop();
  const count = logs.length;
  db.sql.exec("UPDATE messages SET status = 'pending' WHERE message_id = 'waiting'");
  await delay(60);
  assert.equal(logs.length, count);
  assert.equal(logs.filter((line) => line.includes("消息判定监看已停止")).length, 1);
  assert.deepEqual(errors, []);

  const configPath = join(directory, "custom.json");
  await writeFile(configPath, JSON.stringify({ database }));
  const snapshot = spawnSync(
    process.execPath,
    [join(appDirectory, "scripts/show-observations.mjs"), configPath],
    {
      cwd: directory,
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  assert.equal(snapshot.status, 0, snapshot.error?.message ?? snapshot.stderr);
  assert.match(snapshot.stdout, /message-wake/);
  assert.match(snapshot.stdout, /wake（整批）/);
  assert.match(snapshot.stdout, /直接触发/);
  assert.equal(
    snapshot.stdout.split("\n").filter((line) => line.includes(" | Alice | ")).length,
    32,
  );
});
