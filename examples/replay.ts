import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { Kairos, Database, Tokens } from "../src/index.js";
import type { Action, MessageInput, Notification } from "../src/domain.js";

// 离线回放验证程序的合批和通知流程；这两个预设结果不用于评估模型语义能力。
const expectedActions: Action[] = ["skip", "wake"];
const observed: Array<{ action: Action; texts: string[] }> = [];
const notifications: Notification[] = [];
let now = 1_000_000;
const database = new Database(":memory:");
const kairos = new Kairos({
  database,
  now: () => now,
  tokens: new Tokens("o200k_base"),
  observer: {
    observe: async (batch) => {
      const action = expectedActions.shift();
      if (!action) throw new Error("Unexpected extra model invocation");
      observed.push({ action, texts: batch.snapshot.new.map((message) => message.text) });
      return action;
    },
  },
  summarizer: { summarize: async () => "大家在讨论周末去公园。" },
  onTrigger: async (notification) => {
    notifications.push(notification);
  },
});
function receive(at: number, id: string, text: string, extra: Partial<MessageInput> = {}): void {
  now = 1_000_000 + at;
  kairos.receive({
    conversation_id: "park-group",
    message_id: id,
    sender_id: "zhang",
    bot_id: "bot",
    content: { text, attachments: [] },
    ...extra,
  });
  kairos.tick();
}
async function advance(at: number): Promise<void> {
  now = 1_000_000 + at;
  kairos.tick();
  await kairos.idle();
  await setImmediate();
}
try {
  receive(0, "m1", "周末想出去走走");
  receive(80, "m2", "去公园？", { sender_id: "li" });
  receive(160, "m3", "周六下午吧");
  await advance(360);
  receive(1000, "m4", "帮我们看看天气", { mentions: ["bot"] });
  receive(1100, "m5", "你们在哪个城市？", { sender_id: "bot", reply_to: { message_id: "m4" } });
  receive(1200, "m6", "杭州");
  receive(1240, "m7", "下午两点左右");
  await advance(1320);
  assert.deepEqual(
    observed.map((batch) => batch.action),
    ["skip", "wake"],
  );
  assert.deepEqual(
    notifications.map((n) => n.observation_window_end_message_id),
    ["m4", "m7"],
  );
  console.log(JSON.stringify({ observed, notifications, result: "回放通过" }, null, 2));
} finally {
  await kairos.stop();
  database.close();
}
