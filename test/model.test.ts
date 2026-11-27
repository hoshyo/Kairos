import assert from "node:assert/strict";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { AIObserver } from "../src/model/observer.js";
import { AISummarizer } from "../src/model/summarizer.js";
import { HistoryReader } from "../src/context/history.js";
import { Tokens } from "../src/context/tokens.js";
import { defaultTuning } from "../src/config.js";
import { fixture, message } from "./helpers.js";

function result(text: string): LanguageModelV4GenerateResult {
  return {
    content: [{ type: "text", text }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 10, text: 10, reasoning: 0 },
    },
    warnings: [],
  };
}
function readerResult(toolCallId = "read-1"): LanguageModelV4GenerateResult {
  return {
    ...result(""),
    content: [{ type: "tool-call", toolCallId, toolName: "read_history", input: '{"limit":2}' }],
    finishReason: { unified: "tool-calls", raw: "tool-calls" },
  };
}
function setup(model: MockLanguageModelV4) {
  const f = fixture();
  f.engine.receive(message("background", "机器人问了地点", { sender_id: "bot" }));
  f.engine.receive(message("a", "杭州"));
  const parts = f.engine.messages.pending("group");
  const batch = f.engine.batches.create(parts, f.engine.context.snapshot(parts), f.now);
  const tokens = new Tokens("o200k_base");
  return {
    f,
    batch,
    observer: new AIObserver(
      model,
      "Judge wake/skip from new messages.",
      new HistoryReader(f.engine.messages, tokens),
      tokens,
      defaultTuning,
    ),
  };
}

test("AI SDK executes a read step and a final structured step, preserving paired tools", async (t) => {
  const model = new MockLanguageModelV4({
    doGenerate: [readerResult(), result('{"action":"wake"}')],
  });
  const { f, observer, batch } = setup(model);
  t.after(f.close);
  let checkpoints = 0;
  assert.equal(
    await observer.observe(batch, new AbortController().signal, () => {
      checkpoints++;
    }),
    "wake",
  );
  assert.equal(model.doGenerateCalls.length, 2);
  assert.ok(checkpoints >= 3);
  assert.equal(model.doGenerateCalls[1]!.toolChoice?.type, "none");
  assert.ok(model.doGenerateCalls[1]!.prompt.some((m) => m.role === "tool"));
  assert.deepEqual(
    batch.snapshot.steps.map((m) => m.role),
    ["assistant", "tool"],
  );
  assert.equal(
    model.doGenerateCalls[0]!.prompt.filter((m) => m.role === "assistant").length,
    0,
    "real bot messages are user data",
  );
});

test("a second-step failure retries using saved tool results, never a newer background", async (t) => {
  let call = 0;
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      call++;
      if (call === 1) return readerResult();
      if (call === 2) throw new Error("provider offline");
      return result('{"action":"skip"}');
    },
  });
  const { f, observer, batch } = setup(model);
  t.after(f.close);
  await assert.rejects(() =>
    observer.observe(batch, new AbortController().signal, () => f.engine.batches.checkpoint(batch)),
  );
  assert.equal(call, 2);
  assert.deepEqual(
    batch.snapshot.steps.map((m) => m.role),
    ["assistant", "tool"],
  );
  f.engine.receive(message("later", "未来的问题", { sender_id: "bot" }));
  assert.equal(await observer.observe(batch, new AbortController().signal, () => {}), "skip");
  assert.ok(JSON.stringify(model.doGenerateCalls[2]!.prompt).includes("read_history"));
  assert.ok(!JSON.stringify(model.doGenerateCalls[2]!.prompt).includes("未来的问题"));
});

test("invalid action values and extra output fields are rejected instead of becoming skip", async (t) => {
  for (const output of ['{"action":"maybe"}', '{"action":"wake","messages":[1]}', "not JSON"]) {
    const model = new MockLanguageModelV4({ doGenerate: result(output) });
    const { f, observer, batch } = setup(model);
    t.after(f.close);
    await assert.rejects(() => observer.observe(batch, new AbortController().signal, () => {}));
    assert.equal(model.doGenerateCalls.length, 1);
  }
});

test("the hard input budget is checked again after tools, before another provider call", async (t) => {
  const model = new MockLanguageModelV4({
    doGenerate: [readerResult("甲".repeat(8000)), result('{"action":"wake"}')],
  });
  const { f, observer, batch } = setup(model);
  t.after(f.close);
  await assert.rejects(
    () => observer.observe(batch, new AbortController().signal, () => {}),
    /hard limit/,
  );
  assert.equal(model.doGenerateCalls.length, 1);
});

test("summary uses independent text output and refuses a truncated response", async () => {
  const model = new MockLanguageModelV4({
    doGenerate: { ...result("背景"), finishReason: { unified: "length", raw: "length" } },
  });
  const summarizer = new AISummarizer(
    model,
    "Summarize old history.",
    new Tokens("o200k_base"),
    defaultTuning,
  );
  await assert.rejects(
    () =>
      summarizer.summarize(
        "",
        [{ number: 1, author: "u1", text: "旧背景" }],
        new AbortController().signal,
      ),
    /truncated/,
  );
  assert.equal(
    model.doGenerateCalls[0]!.responseFormat,
    undefined,
    "plain text uses no JSON response schema",
  );
});

test("even valid JSON is not accepted after a truncated observation", async (t) => {
  const model = new MockLanguageModelV4({
    doGenerate: {
      ...result('{"action":"wake"}'),
      finishReason: { unified: "length", raw: "length" },
    },
  });
  const { f, observer, batch } = setup(model);
  t.after(f.close);
  await assert.rejects(() => observer.observe(batch, new AbortController().signal, () => {}));
});
