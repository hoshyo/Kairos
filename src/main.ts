import { resolve } from "node:path";
import { loadConfig, resolveSatoriToken } from "./config.js";
import { startKairos } from "./service.js";

const config = await loadConfig(resolve(process.argv[2] ?? "kairos.config.json"));
const service = await startKairos(config, {
  satoriToken: resolveSatoriToken(),
});
process.once("SIGINT", () => void service.stop());
process.once("SIGTERM", () => void service.stop());
