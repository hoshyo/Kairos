import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startObservationMonitor } from "../tools/runtime/observations.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

try {
  let watch = false;
  let configPath;
  for (const argument of process.argv.slice(2)) {
    if (argument === "--watch") watch = true;
    else if (!argument.startsWith("-") && !configPath) configPath = resolve(root, argument);
    else throw new Error("用法：node scripts/show-observations.mjs [--watch] [配置路径]");
  }
  const config = JSON.parse(
    await readFile(configPath ?? resolve(root, "kairos.config.json"), "utf8"),
  );
  const monitor = startObservationMonitor(resolve(root, config.database ?? "data/kairos.sqlite"), {
    watch,
  });
  if (watch) {
    process.once("SIGINT", () => monitor.stop());
    process.once("SIGTERM", () => monitor.stop());
  }
} catch (error) {
  console.error(`[Kairos] 无法查看消息判定：${error.message}`);
  process.exitCode = 1;
}
