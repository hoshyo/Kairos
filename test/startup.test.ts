import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { appDirectory } from "../src/config.js";

test(
  "the service entry point connects Satori, the real SDK provider adapter and HTTP delivery",
  { timeout: 15_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "kairos-startup-"));
    let modelRequest: Record<string, unknown> | undefined;
    let notification: Record<string, unknown> | undefined;
    let satoriToken: string | undefined;
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      if (request.url === "/model/v1/chat/completions") {
        modelRequest = JSON.parse(body) as Record<string, unknown>;
        response.setHeader("Content-Type", "application/json");
        response.end(
          JSON.stringify({
            id: "completion-1",
            object: "chat.completion",
            created: 1,
            model: "test-observer",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: '{"action":"wake"}' },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
          }),
        );
      } else if (request.url === "/wake") {
        notification = JSON.parse(body) as Record<string, unknown>;
        response.writeHead(202).end();
      } else response.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const sockets = new WebSocketServer({ server, path: "/satori/v1/events" });
    sockets.on("connection", (socket) => {
      socket.on("message", (raw) => {
        const frame = JSON.parse(String(raw)) as { op: number; body?: { token?: string } };
        if (frame.op === 1) socket.send(JSON.stringify({ op: 2, body: {} }));
        if (frame.op !== 3) return;
        satoriToken = frame.body?.token;
        socket.send(JSON.stringify({ op: 4, body: { logins: [] } }));
        socket.send(
          JSON.stringify({
            op: 0,
            body: {
              sn: 1,
              type: "message-created",
              login: { platform: "qq", user: { id: "bot" } },
              user: { id: "alice" },
              channel: { id: "group" },
              message: { id: "message-1", content: "请帮我看看这段对话" },
            },
          }),
        );
      });
    });
    const provider = {
      provider: "openai-compatible",
      model: "test-observer",
      apiKeyEnv: "KAIROS_TEST_MODEL_KEY",
      baseURL: `${base}/model/v1`,
    };
    const path = join(directory, "config.json");
    await writeFile(
      path,
      JSON.stringify({
        database: join(directory, "db.sqlite"),
        tokenizer: "o200k_base",
        observer: provider,
        summarizer: provider,
        callback: { url: `${base}/wake` },
        satori: {
          source: "startup-test",
          baseURL: `${base}/satori/v1`,
        },
      }),
    );
    const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts", path], {
      cwd: appDirectory,
      env: {
        ...process.env,
        KAIROS_TEST_MODEL_KEY: "local-test-key",
        SATORI_TOKEN: "external-gateway-key",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      output += String(chunk);
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once("close", (code, signal) => resolve({ code, signal })),
    );
    t.after(async () => {
      child.kill("SIGTERM");
      const kill = setTimeout(() => child.kill("SIGKILL"), 3000);
      await exited;
      clearTimeout(kill);
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    });
    const deadline = Date.now() + 10_000;
    while (!notification && Date.now() < deadline && child.exitCode === null) await delay(10);
    assert.ok(notification, output);
    assert.equal(satoriToken, "external-gateway-key");
    assert.equal(notification.observation_window_end_message_id, "message-1");
    assert.equal(notification.conversation_id, "startup-test/qq/bot/group");
    assert.equal((modelRequest?.response_format as { type?: string })?.type, "json_schema");
    assert.ok(Array.isArray(modelRequest?.tools));
    assert.ok(!output.includes("local-test-key"));
    assert.ok(!output.includes("external-gateway-key"));
    child.kill("SIGTERM");
    // Windows 的 child.kill 会强制终止进程，不会执行进程内的 SIGTERM 处理器。
    assert.deepEqual(
      await exited,
      process.platform === "win32" ? { code: null, signal: "SIGTERM" } : { code: 0, signal: null },
      output,
    );
    if (process.platform !== "win32") assert.match(output, /"event":"service.stopped"/);
  },
);
