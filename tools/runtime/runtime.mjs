import { startKairos } from "../../src/service.ts";
import { resolveSatoriToken } from "../../src/config.ts";

export async function startApplication(config, server, options = {}) {
  let gateway;
  let kairos;
  let stopping;
  function stop() {
    return (stopping ??= (async () => {
      try {
        await kairos?.stop();
      } finally {
        await gateway?.stop();
      }
    })());
  }
  try {
    if (server) {
      const { startGateway } = await import("./gateway.mjs");
      gateway = await startGateway(server, options);
    }
    kairos = await startKairos(config, {
      satoriToken: server?.token ?? resolveSatoriToken(),
      log: options.log,
    });
    return { stop, gateway };
  } catch (error) {
    await stop();
    throw error;
  }
}
