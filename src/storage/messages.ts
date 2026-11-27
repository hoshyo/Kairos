import type { Database } from "./database.js";
import type { Fragment, Message, MessageStatus, Part, StoredMessage } from "../domain.js";

type Row = Record<string, unknown>;
function readMessage(row: Row): StoredMessage {
  return {
    sequence: Number(row.sequence),
    receivedAt: Number(row.received_at),
    alias: String(row.alias),
    status: row.status as MessageStatus,
    message: JSON.parse(String(row.data)) as Message,
    deliveryId: row.delivery_id === null ? null : String(row.delivery_id),
  };
}
function readPart(row: Row): Part {
  return {
    ...readMessage(row),
    partId: Number(row.part_id),
    fragment: JSON.parse(String(row.fragment)) as Fragment,
    state: row.part_state as Part["state"],
  };
}
const partQuery = `SELECT m.*, p.id AS part_id, p.fragment, p.state AS part_state
  FROM parts p JOIN messages m ON m.sequence = p.message_sequence`;

export class Messages {
  constructor(readonly db: Database) {}
  get(conversationId: string, messageId: string): StoredMessage | undefined {
    const row = this.db.sql
      .prepare("SELECT * FROM messages WHERE conversation_id = ? AND message_id = ?")
      .get(conversationId, messageId);
    return row && readMessage(row);
  }
  bySequence(sequence: number): StoredMessage {
    const row = this.db.sql.prepare("SELECT * FROM messages WHERE sequence = ?").get(sequence);
    if (!row) throw new Error(`Unknown message sequence: ${sequence}`);
    return readMessage(row);
  }
  alias(conversationId: string, senderId: string, botId: string): string {
    if (senderId === botId) return "bot";
    const row = this.db.sql
      .prepare("SELECT alias FROM aliases WHERE conversation_id = ? AND sender_id = ?")
      .get(conversationId, senderId);
    if (row) return String(row.alias);
    const count = this.db.sql
      .prepare("SELECT count(*) AS n FROM aliases WHERE conversation_id = ?")
      .get(conversationId)!;
    const alias = `u${Number(count.n) + 1}`;
    this.db.sql
      .prepare("INSERT INTO aliases VALUES (?, ?, ?)")
      .run(conversationId, senderId, alias);
    return alias;
  }
  insert(
    message: Message,
    fragments: Fragment[],
    status: MessageStatus,
    now: number,
  ): StoredMessage {
    const alias = this.alias(message.conversation_id, message.sender_id, message.bot_id);
    const result = this.db.sql
      .prepare(
        `INSERT INTO messages
      (conversation_id, message_id, received_at, alias, data, status) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.conversation_id,
        message.message_id,
        now,
        alias,
        JSON.stringify(message),
        status,
      );
    const sequence = Number(result.lastInsertRowid);
    const insert = this.db.sql.prepare(
      "INSERT INTO parts(message_sequence, fragment, state) VALUES (?, ?, ?)",
    );
    for (const fragment of fragments)
      insert.run(sequence, JSON.stringify(fragment), status === "pending" ? "pending" : "done");
    return this.bySequence(sequence);
  }
  pending(conversationId: string, limit = 256): Part[] {
    return this.db.sql
      .prepare(
        `${partQuery} WHERE m.conversation_id = ? AND p.state = 'pending' ORDER BY p.id LIMIT ?`,
      )
      .all(conversationId, limit)
      .map(readPart);
  }
  parts(conversationId: string, after = 0, through = Number.MAX_SAFE_INTEGER): Part[] {
    return this.db.sql
      .prepare(`${partQuery} WHERE m.conversation_id = ? AND p.id > ? AND p.id <= ? ORDER BY p.id`)
      .all(conversationId, after, through)
      .map(readPart);
  }
  byPartIds(ids: number[]): Part[] {
    if (!ids.length) return [];
    return this.db.sql
      .prepare(`${partQuery} WHERE p.id IN (${ids.map(() => "?").join(",")}) ORDER BY p.id`)
      .all(...ids)
      .map(readPart);
  }
  conversations(): string[] {
    return this.db.sql
      .prepare("SELECT DISTINCT conversation_id FROM messages")
      .all()
      .map((r) => String(r.conversation_id));
  }
  pendingCount(): number {
    return Number(
      this.db.sql.prepare("SELECT count(*) AS n FROM parts WHERE state != 'done'").get()!.n,
    );
  }
  pendingTail(conversationId: string): number {
    const row = this.db.sql
      .prepare(
        `SELECT max(p.id) AS id FROM parts p JOIN messages m ON m.sequence = p.message_sequence
        WHERE m.conversation_id = ? AND p.state = 'pending'`,
      )
      .get(conversationId);
    return Number(row?.id ?? 0);
  }
  updateReply(
    sequence: number,
    senderId?: string,
    missing = false,
    content?: string,
    sentAt?: number,
  ): void {
    const record = this.bySequence(sequence);
    if (!record.message.reply_to) return;
    record.message.reply_to = {
      ...record.message.reply_to,
      sender_id: senderId,
      missing,
      content,
      sent_at: sentAt,
    };
    this.db.sql
      .prepare("UPDATE messages SET data = ? WHERE sequence = ?")
      .run(JSON.stringify(record.message), sequence);
  }
  unresolvedReplies(): StoredMessage[] {
    return this.db.sql
      .prepare("SELECT * FROM messages WHERE status IN ('pending', 'observed')")
      .all()
      .map(readMessage)
      .filter(
        (r) => r.message.reply_to && !r.message.reply_to.sender_id && !r.message.reply_to.missing,
      );
  }
}
