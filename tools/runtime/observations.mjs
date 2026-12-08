import { DatabaseSync } from "node:sqlite";

export function startObservationMonitor(
  database,
  { watch = true, intervalMs = 1000, output = console } = {},
) {
  const db = new DatabaseSync(database, { readOnly: true });
  let timer;
  let lastSequence = 0;
  const pending = new Map();
  let stopped = false;
  let watching = false;

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    db.close();
    if (watching) output.log("[Kairos] 消息判定监看已停止。");
  }

  try {
    const query = `
      SELECT m.sequence, m.received_at, m.data, m.status, m.delivery_id,
        d.state AS delivery_state, d.error AS delivery_error,
        EXISTS (SELECT 1 FROM parts p JOIN batches b ON b.id = p.batch_id
          WHERE p.message_sequence = m.sequence AND b.state = 'pending'
            AND b.error IS NOT NULL) AS observation_failed
      FROM messages m LEFT JOIN deliveries d ON d.id = m.delivery_id
    `;
    const newMessages = db.prepare(`${query} WHERE m.sequence > ? ORDER BY m.sequence`);
    const pendingMessage = db.prepare(`${query} WHERE m.sequence = ?`);

    function show() {
      // 已完成的消息不再轮询；未完成的旧消息不会因新消息增多而漏掉更新。
      const records = [];
      for (const sequence of pending.keys()) {
        const row = pendingMessage.get(sequence);
        if (row) records.push(row);
        else pending.delete(sequence);
      }
      for (const row of newMessages.iterate(lastSequence)) records.push(row);
      for (const row of records) {
        lastSequence = Math.max(lastSequence, row.sequence);
        const message = JSON.parse(row.data);
        const result =
          row.status === "direct"
            ? "直接触发"
            : row.delivery_id
              ? "wake（整批）"
              : row.status === "observed"
                ? "skip"
                : row.status === "background"
                  ? "背景消息"
                  : row.observation_failed
                    ? "判断失败，等待重试"
                    : "等待判断";
        const delivery =
          row.delivery_state === "confirmed"
            ? "已送达"
            : row.delivery_error
              ? "投递失败，等待重试"
              : row.delivery_state === "pending"
                ? "等待投递"
                : "—";
        const columns = [
          new Date(row.received_at).toLocaleString("zh-CN", {
            timeZone: "Asia/Shanghai",
            hour12: false,
          }),
          message.sender_id,
          message.content.text,
          result,
          delivery,
        ];
        const fingerprint = JSON.stringify(columns);
        if (pending.get(row.sequence) !== fingerprint) {
          // 只追加这一条的实质变化；重试次数和错误详情变化不重复输出。
          output.log(columns.map((value) => JSON.stringify(value).slice(1, -1)).join(" | "));
        }
        const unresolvedReply =
          ["pending", "observed"].includes(row.status) &&
          message.reply_to &&
          !message.reply_to.sender_id &&
          !message.reply_to.missing;
        if (row.status === "pending" || row.delivery_state === "pending" || unresolvedReply) {
          pending.set(row.sequence, fingerprint);
        } else pending.delete(row.sequence);
      }
    }

    output.log("时间（北京时间） | 发送者 | 内容 | 判定 | 通知");
    show();
    if (watch) {
      timer = setInterval(() => {
        try {
          show();
        } catch (error) {
          output.error(`[Kairos] 消息判定监看失败：${error.message}`);
          stop();
        }
      }, intervalMs);
      watching = true;
      output.log("[Kairos] 消息判定监看已启动。");
    } else stop();
    return { stop };
  } catch (error) {
    stop();
    throw error;
  }
}
