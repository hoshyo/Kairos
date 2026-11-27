import { startKairos } from "../../src/service.ts";
import { startKoishi } from "./koishi.mjs";

export async function startSandbox(config, server, { log } = {}) {
  const gateway = await startKoishi(server);
  let kairos;
  try {
    // Sandbox 两端使用相同令牌；消息仍经过真实的 Satori HTTP/WebSocket 接口。
    kairos = await startKairos(config, { satoriToken: server.token, log });
  } catch (error) {
    await gateway.stop();
    throw error;
  }

  let stopping;
  function stop() {
    return (stopping ??= (async () => {
      try {
        await kairos.stop();
      } finally {
        await gateway.stop();
      }
    })());
  }
  return { stop };
}
