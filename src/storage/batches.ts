import { randomUUID } from "node:crypto";
import type { Action, Batch, Notification, Part, Snapshot } from "../domain.js";
import type { Database } from "./database.js";

export class BatchInvalidated extends Error {}

export class Batches {
  constructor(readonly db: Database) {}

  create(parts: Part[], snapshot: Snapshot, now: number): Batch {
    const last = parts.at(-1);
    if (!last) throw new Error("Cannot freeze an empty batch");
    const batch: Batch = {
      id: randomUUID(),
      conversationId: last.message.conversation_id,
      partIds: parts.map((p) => p.partId),
      endMessageId: last.message.message_id,
      snapshot,
      attempts: 0,
      dueAt: now,
      createdAt: now,
    };
    this.db.transaction(() => {
      for (const part of parts) {
        const result = this.db.sql
          .prepare(
            "UPDATE parts SET state = 'batched', batch_id = ? WHERE id = ? AND state = 'pending'",
          )
          .run(batch.id, part.partId);
        if (Number(result.changes) !== 1)
          throw new BatchInvalidated("Candidate changed during preparation");
      }
      this.db.sql
        .prepare("INSERT INTO batches(id, conversation_id, data, due_at) VALUES (?, ?, ?, ?)")
        .run(batch.id, batch.conversationId, JSON.stringify(batch), now);
    });
    return batch;
  }
  active(id: string): boolean {
    return (
      this.db.sql.prepare("SELECT 1 FROM batches WHERE id = ? AND state = 'pending'").get(id) !==
      undefined
    );
  }
  due(conversationId: string, now: number): Batch | undefined {
    const row = this.db.sql
      .prepare(
        "SELECT data FROM batches WHERE conversation_id = ? AND state = 'pending' AND due_at <= ? ORDER BY due_at, rowid LIMIT 1",
      )
      .get(conversationId, now);
    return row ? (JSON.parse(String(row.data)) as Batch) : undefined;
  }
  checkpoint(batch: Batch): void {
    if (!this.active(batch.id))
      throw new BatchInvalidated("Batch was superseded by a direct trigger");
    this.db.sql
      .prepare("UPDATE batches SET data = ?, due_at = ? WHERE id = ?")
      .run(JSON.stringify(batch), batch.dueAt, batch.id);
  }
  fail(batch: Batch, dueAt: number, reason: string): void {
    if (!this.active(batch.id)) return;
    batch.attempts += 1;
    batch.dueAt = dueAt;
    this.checkpoint(batch);
    this.db.sql.prepare("UPDATE batches SET error = ? WHERE id = ?").run(reason, batch.id);
  }
  complete(batch: Batch, action: Action, now: number): boolean {
    return this.db.transaction(() => {
      if (!this.active(batch.id)) return false;
      const notification =
        action === "wake" ? this.notify(batch.conversationId, batch.endMessageId, now) : undefined;
      const sequences = this.db.sql
        .prepare("SELECT DISTINCT message_sequence FROM parts WHERE batch_id = ?")
        .all(batch.id);
      this.db.sql.prepare("UPDATE parts SET state = 'done' WHERE batch_id = ?").run(batch.id);
      for (const row of sequences) {
        const sequence = Number(row.message_sequence);
        if (notification) {
          // 长消息单独成批；其唤醒通知可靠保存后，剩余分段无需继续判断。
          this.db.sql
            .prepare("UPDATE parts SET state = 'done' WHERE message_sequence = ?")
            .run(sequence);
          this.db.sql
            .prepare("UPDATE messages SET delivery_id = ? WHERE sequence = ?")
            .run(notification.delivery_id, sequence);
        }
        const pending = this.db.sql
          .prepare("SELECT 1 FROM parts WHERE message_sequence = ? AND state != 'done' LIMIT 1")
          .get(sequence);
        if (!pending)
          this.db.sql
            .prepare(
              "UPDATE messages SET status = 'observed' WHERE sequence = ? AND status = 'pending'",
            )
            .run(sequence);
      }
      // 完成批次只保留覆盖范围和结果；输入副本只服务于未完成批次的重试。
      const audit = { ...batch, snapshot: undefined };
      this.db.sql
        .prepare(
          "UPDATE batches SET state = 'done', action = ?, data = ?, error = NULL WHERE id = ?",
        )
        .run(action, JSON.stringify(audit), batch.id);
      return true;
    });
  }
  notify(conversationId: string, messageId: string, now: number): Notification {
    const payload: Notification = {
      delivery_id: randomUUID(),
      conversation_id: conversationId,
      observation_window_end_message_id: messageId,
    };
    this.db.sql
      .prepare("INSERT INTO deliveries(id, payload, due_at) VALUES (?, ?, ?)")
      .run(payload.delivery_id, JSON.stringify(payload), now);
    return payload;
  }
  /** Caller owns the transaction together with the message's direct-trigger marker. */
  makeDirect(sequence: number, conversationId: string, messageId: string, now: number): string[] {
    const record = this.db.sql
      .prepare("SELECT delivery_id FROM messages WHERE sequence = ?")
      .get(sequence)!;
    const cancelled = this.db.sql
      .prepare(
        "SELECT DISTINCT b.id FROM batches b JOIN parts p ON p.batch_id = b.id WHERE p.message_sequence = ? AND b.state = 'pending'",
      )
      .all(sequence)
      .map((r) => String(r.id));
    for (const id of cancelled) {
      this.db.sql.prepare("UPDATE batches SET state = 'cancelled' WHERE id = ?").run(id);
      this.db.sql
        .prepare(
          "UPDATE parts SET state = 'pending', batch_id = NULL WHERE batch_id = ? AND state = 'batched'",
        )
        .run(id);
    }
    const id = record.delivery_id ?? this.notify(conversationId, messageId, now).delivery_id;
    this.db.sql
      .prepare("UPDATE messages SET status = 'direct', delivery_id = ? WHERE sequence = ?")
      .run(String(id), sequence);
    this.db.sql
      .prepare("UPDATE parts SET state = 'done', batch_id = NULL WHERE message_sequence = ?")
      .run(sequence);
    return cancelled;
  }
}
