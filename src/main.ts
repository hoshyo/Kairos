import { resolve } from "node:path";
import { appDirectory, loadConfig, loadPrompt, secret } from "./config.js";
import { Database } from "./storage/database.js";
import { Messages } from "./storage/messages.js";
import { Kairos } from "./engine.js";
import { Tokens } from "./context/tokens.js";
import { HistoryReader } from "./context/history.js";
import { AIObserver } from "./model/observer.js";
import { AISummarizer } from "./model/summarizer.js";
import { createModel } from "./model/providers.js";
import { httpTrigger } from "./notifications.js";
import { SatoriClient } from "./satori/client.js";
import type { Log } from "./domain.js";

const config = await loadConfig(resolve(process.argv[2] ?? "kairos.config.json"));
const [observerTemplate, summaryPrompt] = await Promise.all([
  loadPrompt(config.prompts.observer),
  loadPrompt(config.prompts.summarizer),
]);
const observerPrompt = `${observerTemplate}\n\n可信配置：机器人称呼为 ${config.botName}；输入中 bot 是机器人本人。\n接话策略：${config.participation}`;
const tokens = new Tokens(config.tokenizer);
const db = new Database(resolve(appDirectory, config.database));
const log: Log = (event, fields = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));
const observer = new AIObserver(
  createModel(config.observer),
  observerPrompt,
  new HistoryReader(new Messages(db), tokens),
  tokens,
  config.tuning,
);
const summarizer = new AISummarizer(
  createModel(config.summarizer),
  summaryPrompt,
  tokens,
  config.tuning,
);
const engine = new Kairos({
  database: db,
  observer,
  summarizer,
  observerPrompt,
  summaryPrompt,
  tokens,
  tuning: config.tuning,
  onTrigger: httpTrigger(config.callback.url, secret(config.callback.tokenEnv)),
  log,
});
const satori = new SatoriClient(config.satori, secret(config.satori.tokenEnv), engine, db, log);
let closing = false;
async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  await satori.stop();
  await engine.stop();
  db.close();
  log("service.stopped");
}
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
engine.start();
satori.start();
log("service.started", { source: config.satori.source });
