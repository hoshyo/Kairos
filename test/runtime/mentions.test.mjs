import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { normalizeEvent } from "../../src/satori/normalize.ts";
import { expandSandboxMentions } from "../../tools/runtime/sandbox-compatibility.mjs";
import { configuration, connectConsole, launch, onCleanup, waitFor } from "./helpers.mjs";

test("sandbox @bot uses the actual bot ID without expanding names, attributes, quotes or forwards", () => {
  function parse(content) {
    return normalizeEvent(
      {
        type: "message-created",
        login: { platform: "sandbox:test", user: { id: "actual-bot-account" } },
        user: { id: "Alice" },
        channel: { id: "#" },
        message: { id: "test", content: expandSandboxMentions(content, "actual-bot-account") },
      },
      "test",
    );
  }
  for (const content of ["@bot", "@bot 你好", "@bot你好", "请@bot，帮忙看看", "<b>@bot</b>"]) {
    assert.deepEqual(parse(content).mentions, ["actual-bot-account"], content);
  }
  for (const content of [
    "@bot123 @bot-helper @bot_name person@bot.com @bot.example",
    '<quote id="old"><author id="Alice"/>@bot</quote>',
    "<message>@bot</message>",
    '<img src="https://example.org/@bot"/>',
    '&lt;at id="actual-bot-account"/&gt;',
  ])
    assert.deepEqual(parse(content).mentions, [], content);
  assert.deepEqual(parse('<at id="someone-else" name="@bot"/>').mentions, ["someone-else"]);
  const quoted = parse('<quote id="old">@bot</quote>@bot &lt;hello&gt;');
  assert.deepEqual(quoted.mentions, ["actual-bot-account"]);
  assert.equal(quoted.reply_to.message_id, "old");
  assert.match(quoted.content.text, /<hello>/);
});

test(
  "typing @bot in sandbox creates a real mention and confirmed callback without a model call",
  { timeout: 20_000 },
  async (t) => {
    const f = await configuration(t);
    await f.save();
    const runtime = launch(t, f.path, f.env);
    await waitFor(() => runtime.output().includes('"event":"satori.ready"'), runtime.output);
    const client = await connectConsole(t, f.config, runtime.output);
    const db = new DatabaseSync(f.config.database, { readOnly: true });
    onCleanup(t, () => db.close());
    const platform = "sandbox:mention-test";
    const allMessages = () => db.prepare("SELECT * FROM messages ORDER BY sequence").all();
    for (const text of ["@bot 你好", "请@bot，帮忙看看", "@bot你好"]) {
      await client.rpc("sandbox/send-message", platform, "Alice", "#", text);
    }
    await waitFor(
      () =>
        db.prepare("SELECT count(*) AS n FROM deliveries WHERE state = 'confirmed'").get().n === 3,
      runtime.output,
    );
    const direct = allMessages();
    assert.equal(direct.length, 3);
    for (const row of direct) {
      const message = JSON.parse(row.data);
      assert.equal(row.status, "direct");
      assert.deepEqual(message.mentions, [message.bot_id]);
      assert.match(message.raw.message.content, /<at id="koishi" name="bot"\/>/);
    }
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM batches").get().n,
      0,
      "direct @ must not create a model batch",
    );
    assert.doesNotMatch(runtime.output(), /判断失败|observation.retry/);
    const requests = (await readFile(join(f.directory, "sandbox-callbacks.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.deepEqual(
      requests.map((request) => request.body.observation_window_end_message_id).sort(),
      direct.map((row) => row.message_id).sort(),
    );

    await client.rpc(
      "sandbox/send-message",
      platform,
      "Alice",
      "#",
      "@bot123 @bot-helper person@bot.com",
    );
    await client.rpc("sandbox/send-message", platform, "Alice", "#", "看上一句", {
      id: direct[0].message_id,
      user: "Alice",
      content: "@bot 你好",
    });
    await waitFor(() => allMessages().length === 5, runtime.output);
    for (const row of allMessages().slice(3)) {
      assert.notEqual(row.status, "direct");
      assert.equal(row.delivery_id, null);
      assert.deepEqual(JSON.parse(row.data).mentions, []);
    }
    assert.equal(JSON.parse(allMessages().at(-1).data).reply_to.message_id, direct[0].message_id);
    assert.equal(await runtime.stop(), 0, runtime.output());
  },
);
