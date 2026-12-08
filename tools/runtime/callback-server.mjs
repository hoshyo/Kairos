import { appendFile, mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname } from "node:path";

export function callbackAddress(value) {
  const url = new URL(value);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.hash ||
    url.port === "0"
  ) {
    throw new Error(
      "沙盒回调接收服务需要本机 HTTP 地址和固定端口；使用已有接收方请添加 --external-callback。",
    );
  }
  return {
    host: url.hostname.replace(/^\[|\]$/g, ""),
    port: Number(url.port || 80),
    path: `${url.pathname}${url.search}`,
  };
}

export async function startCallbackServer({ url, token, logPath, output = console }) {
  const address = callbackAddress(url);
  await mkdir(dirname(logPath), { recursive: true });
  const tasks = new Set();
  const server = createServer((request, response) => {
    const task = receive(request, response)
      .catch((error) => {
        output.error(`[Kairos Callback] 请求接收失败：${error.message}`);
        if (!response.headersSent) response.writeHead(500);
        response.end();
      })
      .finally(() => tasks.delete(task));
    tasks.add(task);
  });

  async function receive(request, response) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 1024 * 1024) {
        response.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = raw;
    try {
      body = JSON.parse(raw);
    } catch {
      /* 非 JSON 请求原样展示。 */
    }
    const status =
      request.url !== address.path
        ? 404
        : request.method !== "POST"
          ? 405
          : token && request.headers.authorization !== `Bearer ${token}`
            ? 401
            : 202;
    const record = {
      time: new Date().toISOString(),
      method: request.method,
      path: request.url,
      contentType: request.headers["content-type"] ?? "",
      body,
      status,
    };
    // 先保存收到的内容再确认，沙盒重启后也能查到已接收的通知。
    await appendFile(logPath, `${JSON.stringify(record)}\n`, { flush: true });
    const time = new Date(record.time).toLocaleString("zh-CN", {
      timeZone: "Asia/Shanghai",
      hour12: false,
    });
    output.log(`[${time}] ${record.method} ${record.path} → ${status}`);
    output.log(`Content-Type: ${record.contentType || "未提供"}`);
    output.log(typeof body === "string" ? body || "（空正文）" : JSON.stringify(body, null, 2));
    if (status === 405) response.setHeader("Allow", "POST");
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ accepted: status === 202 }));
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(address.port, address.host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  output.log(`[Kairos Callback] 正在监听 ${url}`);
  output.log(`[Kairos Callback] 请求记录：${logPath}`);
  let stopping;
  return {
    stop() {
      return (stopping ??= (async () => {
        const closed = new Promise((resolve) => server.close(resolve));
        server.closeAllConnections();
        await Promise.allSettled([...tasks]);
        await closed;
        output.log("[Kairos Callback] 接收服务已停止。");
      })());
    },
  };
}
