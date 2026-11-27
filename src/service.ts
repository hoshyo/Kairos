import { resolve } from "node:path";
import { appDirectory, loadPrompt, secret, type Config } from "./config.js";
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

interface ServiceOptions {
  satoriToken?: string;
  log?: Log;
}

const jsonLog: Log = (event, fields = {}) =>
  console.log(JSON.stringify({ time: new Date().toISOString(), event, ...fields }));

// 正式命令和 Sandbox 共用此入口；令牌由启动方直接传入，服务不负责分发或保存它。
export async function startKairos(
  config: Config,
  { satoriToken, log = jsonLog }: ServiceOptions = {},
): Promise<{ stop(): Promise<void> }> {
  const [observerTemplate, summaryPrompt] = await Promise.all([
    loadPrompt(config.prompts.observer),
    loadPrompt(config.prompts.summarizer),
  ]);
  const observerPrompt = `${observerTemplate}\n\n可信配置：机器人称呼为 ${config.botName}；输入中 bot 是机器人本人。\n接话策略：${config.participation}`;
  const observerModel = createModel(config.observer);
  const summaryModel = createModel(config.summarizer);
  const onTrigger = httpTrigger(config.callback.url, secret(config.callback.tokenEnv));
  const tokens = new Tokens(config.tokenizer);
  const db = new Database(resolve(appDirectory, config.database));
  let engine: Kairos | undefined;
  let satori: SatoriClient | undefined;
  let stopping: Promise<void> | undefined;

  function stop(): Promise<void> {
    return (stopping ??= (async () => {
      // 先停止接收，再等待模型和通知任务退出，最后释放数据库。
      try {
        await satori?.stop();
      } finally {
        try {
          await engine?.stop();
        } finally {
          db.close();
          log("service.stopped");
        }
      }
    })());
  }

  try {
    const observer = new AIObserver(
      observerModel,
      observerPrompt,
      new HistoryReader(new Messages(db), tokens),
      tokens,
      config.tuning,
    );
    const summarizer = new AISummarizer(summaryModel, summaryPrompt, tokens, config.tuning);
    engine = new Kairos({
      database: db,
      observer,
      summarizer,
      observerPrompt,
      summaryPrompt,
      tokens,
      tuning: config.tuning,
      onTrigger,
      log,
    });
    satori = new SatoriClient(config.satori, satoriToken, engine, db, log);
    engine.start();
    satori.start();
    log("service.started", { source: config.satori.source });
    return { stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
