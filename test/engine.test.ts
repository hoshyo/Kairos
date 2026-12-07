import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Action } from "../src/domain.js";
import { deferred, fixture, flush, message } from "./helpers.js";

test("warm messages at 0/80/160 ms form one ordered batch at 360 ms", async (t) => {
  const f = fixture({ observe: async () => "wake" });
  t.after(f.close);
  f.engine.receive(message("a"));
  await f.step(0);
  f.at(80);
  f.engine.receive(message("b"));
  await f.step(80);
  f.at(160);
  f.engine.receive(message("c"));
  await f.step(359);
  assert.equal(f.calls.length, 0);
  await f.step(360);
  assert.deepEqual(
    f.calls[0]!.snapshot.new.map((v) => v.text),
    ["a", "b", "c"],
  );
  assert.equal(f.notifications.length, 1);
  assert.deepEqual(Object.keys(f.notifications[0]!).sort(), [
    "conversation_id",
    "delivery_id",
    "observation_window_end_message_id",
  ]);
  assert.equal(f.notifications[0]!.observation_window_end_message_id, "c");
  await f.step(50_000);
  assert.equal(f.calls.length, 1, "no new messages means no model call");
});

test("continuous messages cannot postpone the fixed warm batching cap", async (t) => {
  const f = fixture();
  t.after(f.close);
  for (let at = 0; at <= 500; at += 100) {
    f.at(at);
    f.engine.receive(message(String(at)));
    await f.step(at);
  }
  await f.step(599);
  assert.equal(f.calls.length, 0);
  await f.step(600);
  assert.equal(f.calls.length, 1);
});

test("direct @ bypasses a running observation, and background/self/duplicates never wake", async (t) => {
  const wait = deferred<Action>();
  const f = fixture({ observe: async () => wait.promise });
  t.after(async () => {
    wait.resolve("skip");
    await f.close();
  });
  f.engine.receive(message("ordinary"));
  f.at(200);
  f.engine.tick();
  await flush();
  assert.equal(f.calls.length, 1);
  f.engine.receive(message("direct", "", { mentions: ["bot"] }));
  f.engine.receive(message("direct", "", { mentions: ["bot"] }));
  f.engine.receive(
    message("self", "reply", { sender_id: "bot", mentions: ["bot"], force_trigger: true }),
  );
  f.engine.receive(message("background", "old @", { background_only: true, force_trigger: true }));
  f.engine.receive(message("looks-like-at", "@机器人 hello"));
  await flush();
  assert.equal(f.notifications.length, 1);
  assert.equal(f.notifications[0]!.observation_window_end_message_id, "direct");
  wait.resolve("skip");
  await f.engine.idle();
  await f.step(1200);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(
    f.calls[1]!.snapshot.new.map((v) => v.text),
    ["@机器人 hello"],
  );
});

test("new arrivals do not enter an in-flight snapshot", async (t) => {
  const wait = deferred<Action>();
  let count = 0;
  const f = fixture({ observe: async () => (++count === 1 ? wait.promise : "skip") });
  t.after(async () => {
    wait.resolve("skip");
    await f.close();
  });
  f.engine.receive(message("a"));
  f.at(200);
  f.engine.tick();
  await flush();
  f.at(250);
  f.engine.receive(message("b"));
  assert.deepEqual(
    f.calls[0]!.snapshot.new.map((v) => v.text),
    ["a"],
  );
  wait.resolve("wake");
  await f.engine.idle();
  await flush();
  assert.equal(f.notifications[0]!.observation_window_end_message_id, "a");
  await f.step(1200);
  assert.deepEqual(
    f.calls[1]!.snapshot.new.map((v) => v.text),
    ["b"],
  );
});

test("failed old batch yields to new messages and retries with its original context", async (t) => {
  let count = 0;
  const f = fixture({
    observe: async () => {
      if (++count === 1) throw new Error("timeout");
      return "skip";
    },
  });
  t.after(f.close);
  f.engine.receive(message("question", "老家在哪？", { sender_id: "bob", background_only: true }));
  f.engine.receive(message("old", "杭州"));
  await f.step(200);
  const original = f.calls[0]!.snapshot;
  f.at(300);
  f.engine.receive(message("later-bot", "这次去哪旅行？", { sender_id: "bot" }));
  f.engine.receive(message("new", "下周出发"));
  await f.step(1200);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1]!.endMessageId, "new");
  await f.step(3200);
  assert.equal(f.calls[2]!.endMessageId, "old");
  assert.deepEqual(f.calls[2]!.snapshot, original);
  assert.ok(!JSON.stringify(f.calls[2]!.snapshot).includes("这次去哪旅行"));
});

test("late quote resolution cancels an in-flight batch and re-observes its other messages", async (t) => {
  const wait = deferred<Action>();
  let count = 0;
  const f = fixture({ observe: async () => (++count === 1 ? wait.promise : "wake") });
  t.after(async () => {
    wait.resolve("wake");
    await f.close();
  });
  const quoted = f.engine.receive(
    message("a", "好", { reply_to: { message_id: "missing-bot-message" } }),
  );
  f.engine.receive(message("b", "also look here"));
  f.at(200);
  f.engine.tick();
  await flush();
  f.engine.resolveReply(quoted.sequence, "bot");
  await flush();
  assert.equal(f.notifications[0]!.observation_window_end_message_id, "a");
  wait.resolve("wake");
  await f.engine.idle();
  await f.step(300);
  assert.equal(f.notifications.length, 2);
  assert.equal(f.calls[1]!.endMessageId, "b");
  assert.deepEqual(
    f.calls[1]!.snapshot.new.map((v) => v.text),
    ["also look here"],
  );
  f.engine.resolveReply(quoted.sequence, "bot");
  await flush();
  assert.equal(f.notifications.length, 2);
});

test("messages and recovery cursor roll back together if storage fails", async (t) => {
  const f = fixture();
  t.after(f.close);
  f.db.sql.exec(
    "CREATE TRIGGER reject_part BEFORE INSERT ON parts BEGIN SELECT RAISE(ABORT, 'disk failure'); END;",
  );
  assert.throws(() =>
    f.engine.receive(message("a", "@", { mentions: ["bot"] }), {
      source: "gateway",
      sequence: 101,
    }),
  );
  assert.equal(f.db.cursor("gateway"), undefined);
  assert.equal(f.engine.messages.get("group", "a"), undefined);
  assert.equal(f.db.sql.prepare("SELECT count(*) AS n FROM deliveries").get()!.n, 0);
  f.db.sql.exec("DROP TRIGGER reject_part");
  f.engine.receive(message("a", "@", { mentions: ["bot"] }), { source: "gateway", sequence: 101 });
  assert.equal(f.db.cursor("gateway"), 101);
  await flush();
  assert.equal(f.notifications.length, 1);
});

test("wake and outbox commit atomically, with no completed result after failed notification save", async (t) => {
  const f = fixture({ observe: async () => "wake" });
  t.after(f.close);
  f.engine.receive(message("a"));
  f.db.sql.exec(
    "CREATE TRIGGER reject_delivery BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT, 'disk failure'); END;",
  );
  await f.step(200);
  assert.equal(f.engine.messages.get("group", "a")!.status, "pending");
  assert.equal(f.notifications.length, 0);
  assert.equal(
    f.db.sql.prepare("SELECT count(*) AS n FROM batches WHERE state = 'done'").get()!.n,
    0,
  );
  f.db.sql.exec("DROP TRIGGER reject_delivery");
  await f.step(3200);
  assert.equal(f.notifications.length, 1);
  assert.equal(f.engine.messages.get("group", "a")!.status, "observed");
});

test("notification failures and restart reuse exactly the same three fields without model calls", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "kairos-"));
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {
    // Windows 不允许删除仍被 SQLite 打开的文件；在同一个清理步骤中先关闭再删除。
    await close?.();
    await rm(root, { recursive: true, force: true });
  });
  const path = join(root, "db.sqlite");
  const first = fixture({
    path,
    observe: async () => "wake",
    send: async () => {
      throw new Error("Lost confirmation");
    },
  });
  close = first.close;
  first.engine.receive(message("a"));
  await first.step(200);
  const payload = first.notifications[0]!;
  assert.equal(first.calls.length, 1);
  await first.close();
  close = undefined;
  const restarted = fixture({ path });
  close = restarted.close;
  await restarted.step(3200);
  assert.deepEqual(restarted.notifications, [payload]);
  assert.equal(restarted.calls.length, 0);
  assert.equal(restarted.db.sql.prepare("SELECT state FROM deliveries").get()!.state, "confirmed");
});

test("unfinished batches, original context and receive cursor survive a database reopen", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "kairos-"));
  let close: (() => Promise<void>) | undefined;
  t.after(async () => {
    await close?.();
    await rm(root, { recursive: true, force: true });
  });
  const path = join(root, "db.sqlite");
  const first = fixture({
    path,
    observe: async () => {
      throw new Error("Provider offline");
    },
  });
  close = first.close;
  first.engine.receive(message("a"), { source: "g", sequence: 42 });
  await first.step(200);
  const frozen = first.calls[0]!.snapshot;
  await first.close();
  close = undefined;
  const second = fixture({ path, observe: async () => "wake" });
  close = second.close;
  second.engine.receive(message("new-background", "future", { background_only: true }));
  await second.step(3200);
  assert.deepEqual(second.calls[0]!.snapshot, frozen);
  assert.equal(second.db.cursor("g"), 42);
  assert.equal(second.notifications.length, 1);
});

test("long Unicode messages retain all traceable fragments and remain pending until fully observed", async (t) => {
  const f = fixture({ tuning: { newTokens: 100 } });
  t.after(f.close);
  const text = "杭州🙂下午两点。".repeat(100);
  f.engine.receive(message("long", text));
  const original = f.engine.messages.parts("group");
  assert.ok(original.length > 4);
  assert.equal(original.map((p) => p.fragment.text).join(""), text);
  for (
    let i = 0;
    i < original.length + 2 && f.engine.messages.get("group", "long")!.status === "pending";
    i++
  ) {
    await f.step(200 + i * 1000);
    if (i === 0) assert.equal(f.engine.messages.get("group", "long")!.status, "pending");
  }
  assert.equal(f.engine.messages.get("group", "long")!.status, "observed");
  assert.equal(
    f.calls
      .flatMap((b) => b.snapshot.new)
      .map((v) => v.text)
      .join(""),
    text,
  );
  assert.ok(f.calls.every((b) => b.endMessageId === "long"));
});

test("oversized message waking once retires its remaining fragments, without swallowing another message", async (t) => {
  const f = fixture({ tuning: { newTokens: 100 }, observe: async () => "wake" });
  t.after(f.close);
  f.engine.receive(message("long", "abcdefgh ".repeat(500)));
  f.engine.receive(message("other", "另一个请求"));
  await f.step(200);
  await f.step(225);
  assert.equal(f.notifications.length, 2);
  assert.deepEqual(
    f.notifications.map((p) => p.observation_window_end_message_id),
    ["long", "other"],
  );
  assert.equal(f.engine.messages.pendingCount(), 0);
});

test("hot-member timing changes observation timing but never creates a direct notification for ordinary speech", async (t) => {
  const f = fixture();
  t.after(f.close);
  f.engine.receive(message("at", "", { mentions: ["bot"] }));
  await flush();
  f.at(10);
  f.engine.receive(message("answer", "杭州"));
  await f.step(89);
  assert.equal(f.calls.length, 0);
  await f.step(90);
  assert.equal(f.calls.length, 1);
  assert.equal(f.notifications.length, 1);
});

test("different conversations have separate ordinary runners", async (t) => {
  const wait = deferred<Action>();
  const f = fixture({
    observe: async (batch) => (batch.conversationId === "group" ? wait.promise : "wake"),
  });
  t.after(async () => {
    wait.resolve("skip");
    await f.close();
  });
  f.engine.receive(message("a"));
  f.engine.receive(message("b", "other group", { conversation_id: "other" }));
  f.at(200);
  f.engine.tick();
  await flush();
  assert.equal(f.calls.length, 2);
  assert.equal(f.notifications[0]!.conversation_id, "other");
});

test("an observation timeout leaves its input pending and frees the runner for later input", async (t) => {
  let calls = 0;
  const f = fixture({
    tuning: { observationTimeoutMs: 20 },
    observe: async () => (++calls === 1 ? new Promise<Action>(() => {}) : "skip"),
  });
  t.after(f.close);
  f.engine.receive(message("a"));
  f.at(200);
  f.engine.tick();
  await delay(35);
  await f.engine.idle();
  assert.equal(f.engine.messages.get("group", "a")!.status, "pending");
  assert.equal(f.notifications.length, 0);
  f.at(300);
  f.engine.receive(message("b"));
  await f.step(1200);
  assert.equal(f.calls[1]!.endMessageId, "b");
  assert.equal(f.engine.messages.get("group", "b")!.status, "observed");
});

test("a ready backlog larger than the fetch page drains without restarting the observation interval", async (t) => {
  const f = fixture();
  t.after(f.close);
  for (let i = 0; i < 300; i++) f.engine.receive(message(String(i), `message ${i}`));
  for (let i = 0; i < 20; i++) await f.step(200 + i);
  assert.equal(f.engine.messages.pendingCount(), 0);
  assert.equal(f.calls.length, 19);
});

test("one busy conversation does not monopolize the global observation slot", async (t) => {
  const f = fixture({ tuning: { maxConcurrent: 1 } });
  t.after(f.close);
  for (let i = 0; i < 32; i++) f.engine.receive(message(`a${i}`));
  f.engine.receive(message("b", "another group", { conversation_id: "second" }));
  await f.step(200);
  await f.step(201);
  assert.deepEqual(
    f.calls.slice(0, 2).map((b) => b.conversationId),
    ["group", "second"],
  );
});
