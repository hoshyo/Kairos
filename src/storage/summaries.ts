import type { Database } from "./database.js";
import type { Summary } from "../domain.js";

export class Summaries {
  constructor(readonly db: Database) {}
  get(conversationId: string): Summary {
    const row = this.db.sql
      .prepare("SELECT * FROM summaries WHERE conversation_id = ?")
      .get(conversationId);
    return row
      ? {
          text: String(row.text),
          throughPartId: Number(row.through_part_id),
          lastAttemptAt: Number(row.last_attempt_at),
        }
      : { text: "", throughPartId: 0, lastAttemptAt: 0 };
  }
  attempted(conversationId: string, now: number): void {
    this.db.sql
      .prepare(
        `INSERT INTO summaries(conversation_id, last_attempt_at) VALUES (?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET last_attempt_at = excluded.last_attempt_at`,
      )
      .run(conversationId, now);
  }
  replace(conversationId: string, previous: Summary, text: string, through: number): boolean {
    const result = this.db.sql
      .prepare(
        "UPDATE summaries SET text = ?, through_part_id = ? WHERE conversation_id = ? AND through_part_id = ? AND text = ?",
      )
      .run(text, through, conversationId, previous.throughPartId, previous.text);
    return Number(result.changes) === 1;
  }
}
