import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { Database } from "../src/storage/database.js";
import { Kairos } from "../src/engine.js";
import { SatoriClient } from "../src/satori/client.js";
import { conversationId, normalizeEvent } from "../src/satori/normalize.js";
import { httpTrigger } from "../src/notifications.js";
import { defaultTuning } from "../src/config.js";
import type { Notification } from "../src/domain.js";
import { Tokens } from "../src/context/tokens.js";

function event(id: number, content: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    type: "message-created",
    login: { sn: 99, platform: "qq", user: { id: "robot" } },
    user: { id: "alice" },
    channel: { id: "group-1" },
    message: { id: `m${id}`, content, created_at: 1000 + id },
    ...extra,
  };
}
async function until(check: () => boolean, label: string): Promise<void> {
  const end = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out: ${label}`);
    await delay(10);
  }
}

test("Satori parsing preserves real mentions, quote identity and attachments without trusting display text", () => {
  const parsed = normalizeEvent(
    event(
      1,
      'hi <at id="robot"/><img src="https://example.org/img"/><quote id="old"><author id="bob"/>@机器人<at id="someone"/></quote>',
    ),
    "gateway",
  );
  assert.deepEqual(parsed.mentions, ["robot"]);
  assert.equal(parsed.reply_to?.sender_id, "bob");
  assert.equal(parsed.content.attachments[0]!.type, "img");
  assert.ok(!parsed.content.text.includes("@机器人"));
  assert.equal(parsed.sender_id, "alice");
  assert.equal(parsed.bot_id, "robot");
  assert.equal(parsed.conversation_id, conversationId("gateway", "qq", "robot", "group-1"));
  const falseMention = normalizeEvent(
    event(2, '@机器人 <at type="all"/><quote id="old"><at id="robot"/></quote>'),
    "gateway",
  );
  assert.deepEqual(falseMention.mentions, []);
  assert.equal(falseMention.reply_to?.sender_id, undefined);
  const misleadingName = normalizeEvent(
    event(3, '@bot <at id="another-account" name="bot"/>'),
    "gateway",
  );
  assert.equal(misleadingName.bot_id, "robot");
  assert.deepEqual(misleadingName.mentions, ["another-account"]);
  assert.ok(!misleadingName.mentions.includes(misleadingName.bot_id));
});

test("conversation routing separates sources, accounts and channels; login.sn is never an identity", () => {
  const original = normalizeEvent(event(1, "a"), "gateway");
  const relogged = normalizeEvent(
    event(1, "a", { login: { sn: 1234, platform: "qq", user: { id: "robot" } } }),
    "gateway",
  );
  assert.equal(original.conversation_id, relogged.conversation_id);
  const variants = [
    conversationId("gateway", "qq", "robot", "group-1"),
    conversationId("other", "qq", "robot", "group-1"),
    conversationId("gateway", "qq", "robot2", "group-1"),
    conversationId("gateway", "qq", "robot", "group-2"),
    conversationId("gateway/qq", "robot", "group-1", "x"),
  ];
  assert.equal(new Set(variants).size, variants.length);
});

test("missing sender is rejected; received event time does not impersonate sent_at", () => {
  assert.throws(() => normalizeEvent(event(1, "a", { user: undefined }), "g"), /sender/);
  const result = normalizeEvent(
    event(1, "", { timestamp: 123456, message: { id: "a", content: "" } }),
    "g",
  );
  assert.equal(result.sent_at, null);
});

test("a mock gateway drives real WS reception, reconnect cursor, replay dedup and HTTP retries", async (t) => {
  const received: Notification[] = [];
  const authorization: string[] = [];
  const server = createServer(async (request, response) => {
    if (request.url !== "/kairos/wake") {
      response.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += String(chunk);
    received.push(JSON.parse(body) as Notification);
    authorization.push(request.headers.authorization ?? "");
    response.writeHead(received.length === 1 ? 503 : 202).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const wss = new WebSocketServer({ server, path: "/v1/events" });
  const identifies: Array<{ sn?: number; token?: string }> = [];
  wss.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const payload = JSON.parse(String(raw)) as {
        op: number;
        body: { sn?: number; token?: string };
      };
      if (payload.op === 1) {
        socket.send(JSON.stringify({ op: 2, body: {} }));
        return;
      }
      if (payload.op !== 3) return;
      identifies.push(payload.body);
      socket.send(JSON.stringify({ op: 4, body: { logins: [] } }));
      if (identifies.length === 1) {
        socket.send(JSON.stringify({ op: 0, body: event(1, "普通消息") }));
        socket.send(JSON.stringify({ op: 0, body: event(2, '<at id="robot"/>') }));
        setTimeout(() => socket.close(), 100);
      } else {
        socket.send(JSON.stringify({ op: 0, body: event(2, '<at id="robot"/>') }));
        socket.send(
          JSON.stringify({ op: 0, body: event(3, "机器人回复", { user: { id: "robot" } }) }),
        );
      }
    });
  });
  const db = new Database(":memory:");
  let modelCalls = 0;
  const engine = new Kairos({
    database: db,
    tokens: new Tokens("o200k_base"),
    observer: {
      observe: async () => {
        modelCalls++;
        return "skip";
      },
    },
    summarizer: { summarize: async () => "summary" },
    onTrigger: httpTrigger(`http://127.0.0.1:${port}/kairos/wake`, "callback-test-token"),
    tuning: { ...defaultTuning, tickMs: 5, retryMs: 20 },
  });
  const client = new SatoriClient(
    { source: "gateway", baseURL: `http://127.0.0.1:${port}/v1`, reconnectMs: 10, heartbeatMs: 50 },
    "satori-test-token",
    engine,
    db,
    () => {},
  );
  t.after(async () => {
    await client.stop();
    await engine.stop();
    db.close();
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  engine.start();
  client.start();
  await until(
    () =>
      received.length === 2 &&
      identifies.length >= 2 &&
      db.cursor("gateway") === 3 &&
      modelCalls === 1,
    "gateway integration",
  );
  assert.deepEqual(received[0], received[1]);
  assert.equal(received[0]!.observation_window_end_message_id, "m2");
  assert.deepEqual(Object.keys(received[0]!).sort(), [
    "conversation_id",
    "delivery_id",
    "observation_window_end_message_id",
  ]);
  assert.deepEqual(authorization, ["Bearer callback-test-token", "Bearer callback-test-token"]);
  assert.equal(identifies[0]!.token, "satori-test-token");
  assert.equal(identifies[1]!.sn, 2);
  assert.equal(db.sql.prepare("SELECT count(*) AS n FROM messages").get()!.n, 3);
});
