import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { WebSocket } from "ws";
import { configuration, launch, launchInProcess, listen, onCleanup, waitFor } from "./helpers.mjs";

test(
  "Sandbox uses the default token and rejects unauthenticated requests",
  { timeout: 15_000 },
  async (t) => {
    const f = await configuration(t);
    await f.save();
    const runtime = launch(t, f.path, { ...f.env, SATORI_TOKEN: "" });
    await waitFor(() => runtime.output().includes('"event":"satori.ready"'), runtime.output);
    for (const authorization of [undefined, "Bearer incorrect-token"]) {
      const response = await fetch(`${f.config.satori.baseURL}/message.create`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(authorization ? { Authorization: authorization } : {}),
        },
        body: JSON.stringify({ channel_id: "#", content: "must not be delivered" }),
      });
      assert.equal(response.status, 403);
      assert.equal(await response.text(), "invalid token");
    }
    const authorized = await fetch(`${f.config.satori.baseURL}/login.get`, {
      method: "POST",
      headers: { Authorization: "Bearer kairos-local-token" },
    });
    // 尚未在网页创建机器人：默认令牌应通过鉴权，再返回账号不存在。
    assert.equal(authorized.status, 403);
    assert.equal(await authorized.text(), "login not found");
    assert.ok(!runtime.output().includes("kairos-local-token"));
    // Windows 的外部 SIGTERM 是强制终止；进程内正常关闭由下方集成测试覆盖。
    const code = await runtime.stop();
    assert.deepEqual(
      { code, signal: runtime.child.signalCode },
      process.platform === "win32" ? { code: null, signal: "SIGTERM" } : { code: 0, signal: null },
      runtime.output(),
    );
    if (process.platform !== "win32") assert.match(runtime.output(), /"event":"service.stopped"/);
  },
);

test(
  "Sandbox messages reach the configured model and callback through the production entry point",
  { timeout: 25_000 },
  async (t) => {
    const f = await configuration(t);
    f.env.SATORI_TOKEN = "satori-test-secret";
    const requests = [];
    const notifications = [];
    let action = "skip";
    let failModel = false;
    // 只在自动化测试中提供可控 HTTP 响应；运行入口没有内置模型或回调接收方。
    const service = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += chunk;
      const payload = JSON.parse(body);
      if (request.url === "/model/v1/chat/completions") {
        requests.push({ payload, authorization: request.headers.authorization });
        if (failModel) return response.writeHead(503).end();
        response.setHeader("Content-Type", "application/json");
        response.end(
          JSON.stringify({
            id: `test-${requests.length}`,
            object: "chat.completion",
            created: 1,
            model: payload.model,
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: {
                  role: "assistant",
                  content: JSON.stringify({ action }),
                },
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
          }),
        );
      } else if (request.url === "/configured-wake") {
        notifications.push({ payload, authorization: request.headers.authorization });
        response.writeHead(202).end();
      } else response.writeHead(404).end();
    });
    const api = `http://127.0.0.1:${await listen(service)}`;
    onCleanup(t, () => {
      service.closeAllConnections();
      return new Promise((resolve) => service.close(resolve));
    });
    f.config.observer.baseURL = `${api}/model/v1`;
    f.config.summarizer.baseURL = `${api}/model/v1`;
    f.config.callback.url = `${api}/configured-wake`;
    const prompt = join(f.directory, "observer.md");
    await writeFile(prompt, "Configured observer instructions: judge new messages.");
    f.config.prompts = { observer: prompt };
    await f.save();
    const originalConfig = await readFile(f.path, "utf8");
    // 接收方与 Kairos 使用同一个环境变量令牌，验证启用鉴权后的完整链路。
    const runtime = await launchInProcess(t, f);
    assert.equal(runtime.token, f.env.SATORI_TOKEN);
    await waitFor(() => runtime.output().includes('"event":"satori.ready"'), runtime.output);

    const origin = new URL(f.config.satori.baseURL).origin;
    const page = await fetch(`${origin}/sandbox`);
    assert.equal(page.status, 200);
    await page.body.cancel();
    const socket = new WebSocket(`${origin.replace("http:", "ws:")}/status`);
    onCleanup(t, () => socket.terminate());
    await once(socket, "open");
    const frames = [];
    socket.on("message", (raw) => frames.push(JSON.parse(String(raw))));
    let rpcId = 0;
    const platform = "sandbox:formal-config-test";
    async function send(text, quote, channel = "#") {
      const id = ++rpcId;
      socket.send(
        JSON.stringify({
          type: "sandbox/send-message",
          id,
          args: [platform, "Alice", channel, text, quote],
        }),
      );
      await waitFor(
        () => frames.some((frame) => frame.type === "response" && frame.body.id === id),
        runtime.output,
      );
      const reply = frames.find((frame) => frame.type === "response" && frame.body.id === id);
      assert.equal(reply.body.error, undefined);
    }
    const db = new DatabaseSync(f.config.database);
    onCleanup(t, () => db.close());
    await send("[wake] 是普通文本，不应替代模型判断");
    await waitFor(() => runtime.output().includes('"action":"skip"'), runtime.output);
    assert.equal(requests.length, 1);
    assert.equal(notifications.length, 0);
    assert.equal(requests[0].payload.model, "configured-observer");
    assert.equal(requests[0].authorization, "Bearer observer-test-secret");
    const input = JSON.stringify(requests[0].payload.messages);
    assert.match(input, /Configured observer instructions/);
    assert.match(input, /配置中的机器人/);
    assert.match(input, /配置中的接话策略/);

    action = "wake";
    await send("能帮忙分析一下这个问题吗？");
    await waitFor(() => notifications.length === 1, runtime.output);
    assert.equal(requests.length, 2);
    assert.equal(notifications[0].authorization, "Bearer callback-test-secret");
    assert.equal(
      notifications[0].payload.conversation_id,
      "configured-source/sandbox%3Aformal-config-test/koishi/%23",
    );
    assert.ok(
      frames
        .filter((frame) => frame.type === "sandbox/message")
        .every((frame) => frame.body.user === "Alice"),
      "a wake must not invent a bot reply",
    );

    // 接收方像真实平台一样通过 Satori 发消息；这些真实发送结果应回流为机器人背景。
    const sent = await fetch(`${f.config.satori.baseURL}/message.create`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${runtime.token}`,
        "Satori-Platform": platform,
        "Satori-User-ID": "koishi",
      },
      body: JSON.stringify({ channel_id: "#", content: "接收方实际发送的内容" }),
    });
    assert.equal(sent.status, 200, await sent.clone().text());
    const [message] = await sent.json();
    await waitFor(
      () =>
        db
          .prepare("SELECT 1 FROM messages WHERE message_id = ? AND status = 'background'")
          .get(message.id),
      runtime.output,
    );
    await send("这是对机器人发言的引用", {
      id: message.id,
      content: message.content,
      user: "Koishi",
    });
    await waitFor(() => notifications.length === 2, runtime.output);
    assert.equal(requests.length, 2, "quotes follow the production direct-trigger rule");

    // 模型故障必须走正式重试，不能因为正文带标记就回退到假 wake。
    failModel = true;
    await send("[wake] 模型故障时也不应伪造成功");
    await waitFor(() => runtime.output().includes('"event":"observation.retry"'), runtime.output);
    assert.equal(notifications.length, 2);
    assert.equal(requests.length, 3);
    assert.equal(await readFile(f.path, "utf8"), originalConfig);
    for (const value of Object.values(f.env)) assert.ok(!runtime.output().includes(value));
    assert.ok(!runtime.output().includes(runtime.token));
    // 网页保持连接时也应能退出；重复停止共用同一次资源释放。
    const closed = once(socket, "close");
    await Promise.all([runtime.stop(), runtime.stop(), closed]);
    assert.equal(runtime.output().match(/"event":"service.stopped"/g)?.length, 1);
  },
);
