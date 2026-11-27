import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { generateText, Output } from "ai";
import { createModel } from "../src/model/providers.js";
import { actionSchema } from "../src/domain.js";

for (const provider of ["openai", "openai-compatible"] as const) {
  test(`${provider} sends configured reasoning effort over HTTP and preserves the unset default`, async (t) => {
    const keyName = "KAIROS_PROVIDER_TEST_KEY";
    const before = process.env[keyName];
    process.env[keyName] = "provider-test-key";
    t.after(() => {
      if (before === undefined) delete process.env[keyName];
      else process.env[keyName] = before;
    });
    const requests: { path?: string; body: Record<string, unknown> }[] = [];
    const server = createServer(async (request, response) => {
      let raw = "";
      for await (const chunk of request) raw += String(chunk);
      const body = JSON.parse(raw) as Record<string, unknown>;
      requests.push({ path: request.url, body });
      const content = '{"action":"skip"}';
      const output =
        provider === "openai"
          ? {
              id: "resp_test",
              model: body.model,
              output: [
                {
                  type: "message",
                  id: "msg_test",
                  role: "assistant",
                  content: [{ type: "output_text", text: content, annotations: [] }],
                },
              ],
            }
          : {
              id: "chat_test",
              model: body.model,
              choices: [
                { index: 0, message: { role: "assistant", content }, finish_reason: "stop" },
              ],
            };
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(output));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const port = (server.address() as { port: number }).port;
    for (const reasoningEffort of ["low", undefined] as const) {
      const result = await generateText({
        model: createModel({
          provider,
          model: "gpt-6-luna",
          apiKeyEnv: keyName,
          baseURL: `http://127.0.0.1:${port}/v1`,
          reasoningEffort,
        }),
        prompt: "Judge this test message.",
        output: Output.object({ schema: actionSchema }),
        maxRetries: 0,
      });
      assert.equal(result.output.action, "skip");
      const request = requests.at(-1)!;
      assert.equal(request.body.model, "gpt-6-luna");
      if (provider === "openai") {
        assert.equal(request.path, "/v1/responses");
        assert.equal(
          (request.body.reasoning as { effort?: string } | undefined)?.effort,
          reasoningEffort,
        );
      } else {
        assert.equal(request.path, "/v1/chat/completions");
        assert.equal(request.body.reasoning_effort, reasoningEffort);
      }
    }
    assert.equal(requests.length, 2);
  });
}
