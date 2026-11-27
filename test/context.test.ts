import assert from "node:assert/strict";
import { test } from "node:test";
import { HistoryReader } from "../src/context/history.js";
import { Summaries } from "../src/storage/summaries.js";
import { Tokens } from "../src/context/tokens.js";
import { fixture, message } from "./helpers.js";

test("old background and self messages are summarized without creating observation results or notifications", async (t) => {
  const segments: string[] = [];
  const f = fixture({
    tuning: { recentMessages: 3, summarySegmentTokens: 120, summaryTokens: 50 },
    summarizer: {
      summarize: async (old, segment) => {
        segments.push(JSON.stringify({ old, segment }));
        return "Prior background.";
      },
    },
  });
  t.after(f.close);
  for (let i = 0; i < 15; i++)
    f.engine.receive(message(`old-${i}`, `topic ${i} `.repeat(8), { background_only: true }));
  f.engine.receive(message("own-reply", "a bot reply", { sender_id: "bot" }));
  const summaries = new Summaries(f.db);
  assert.equal(
    await f.engine.context.compress(
      "group",
      Number.MAX_SAFE_INTEGER,
      [],
      new AbortController().signal,
    ),
    true,
  );
  const first = summaries.get("group");
  assert.ok(first.throughPartId > 0 && first.throughPartId < 13);
  assert.equal(
    await f.engine.context.compress(
      "group",
      Number.MAX_SAFE_INTEGER,
      [],
      new AbortController().signal,
    ),
    true,
  );
  assert.ok(summaries.get("group").throughPartId > first.throughPartId);
  assert.ok(segments[1]!.includes("Prior background."));
  assert.equal(f.db.sql.prepare("SELECT count(*) AS n FROM batches").get()!.n, 0);
  assert.equal(f.notifications.length, 0);
  assert.equal(
    f.engine.messages.parts("group").length,
    16,
    "summarization does not delete original records",
  );
});

test("summary failures preserve the previous summary and uncovered history", async (t) => {
  const f = fixture({
    tuning: { recentMessages: 2 },
    summarizer: {
      summarize: async () => {
        throw new Error("offline");
      },
    },
  });
  t.after(f.close);
  for (let i = 0; i < 10; i++)
    f.engine.receive(message(String(i), "background ".repeat(20), { background_only: true }));
  await assert.rejects(() =>
    f.engine.context.compress("group", 999, [], new AbortController().signal),
  );
  const summary = new Summaries(f.db).get("group");
  assert.equal(summary.text, "");
  assert.equal(summary.throughPartId, 0);
  assert.equal(f.engine.messages.parts("group").length, 10);
});

test("unfinished ordinary messages block summary coverage even when newer background is complete", async (t) => {
  const f = fixture({ tuning: { recentMessages: 1 } });
  t.after(f.close);
  f.engine.receive(message("unobserved", "do not compress"));
  for (let i = 0; i < 20; i++)
    f.engine.receive(message(`b${i}`, "background ".repeat(100), { background_only: true }));
  assert.equal(
    await f.engine.context.compress("group", 9999, [], new AbortController().signal),
    false,
  );
  assert.equal(new Summaries(f.db).get("group").throughPartId, 0);
});

test("history and quote tools cannot read later messages or another conversation", async (t) => {
  const f = fixture();
  t.after(f.close);
  f.engine.receive(message("old", "past", { background_only: true }));
  f.engine.receive(message("a", "old question", { reply_to: { message_id: "future" } }));
  await f.step(200);
  const snapshot = f.calls[0]!.snapshot;
  f.engine.receive(message("future", "do not leak future", { sender_id: "bot" }));
  f.engine.receive(
    message("other", "do not leak other group", {
      conversation_id: "elsewhere",
      background_only: true,
    }),
  );
  const history = new HistoryReader(f.engine.messages, new Tokens("o200k_base"));
  assert.ok(JSON.stringify(history.history(snapshot, undefined, 8)).includes("past"));
  assert.ok(!JSON.stringify(history.history(snapshot, undefined, 8)).includes("do not leak"));
  assert.match(JSON.stringify(history.reference(snapshot, snapshot.new[0]!.number)), /missing/);
});

test("budget splitting freezes the actual final message and excludes later candidate history", async (t) => {
  const f = fixture({ tuning: { newTokens: 100 } });
  t.after(f.close);
  f.engine.receive(message("a", "alpha ".repeat(45)));
  f.engine.receive(message("b", "beta ".repeat(45)));
  await f.step(200);
  assert.equal(f.calls[0]!.endMessageId, "a");
  assert.ok(!JSON.stringify(f.calls[0]!.snapshot).includes("beta"));
  assert.equal(f.calls[0]!.snapshot.endPartId, f.calls[0]!.partIds.at(-1));
});

test("a failed preparation retries compression on its old snapshot without later conversation", async (t) => {
  let summaries = 0;
  const inputs: string[] = [];
  const f = fixture({
    tuning: { recentMessages: 3 },
    summarizer: {
      summarize: async (_old, segment) => {
        inputs.push(JSON.stringify(segment));
        if (++summaries === 1) throw new Error("temporary summary failure");
        return "Old topics and facts.";
      },
    },
  });
  t.after(f.close);
  for (let i = 0; i < 12; i++)
    f.engine.receive(
      message(`old${i}`, `话题${i} ` + "这是已经保存的旧背景。".repeat(60), {
        background_only: true,
      }),
    );
  f.engine.receive(message("target", "这个还需要继续吗？"));
  await f.step(200);
  assert.equal(f.calls.length, 0);
  assert.ok(summaries >= 1);
  f.at(300);
  f.engine.receive(message("future", "later-question-only", { sender_id: "bot" }));
  await f.step(3200);
  assert.equal(f.calls.length, 1);
  assert.ok(!JSON.stringify(f.calls[0]!.snapshot).includes("later-question-only"));
  assert.ok(!inputs.join("\n").includes("later-question-only"));
});
