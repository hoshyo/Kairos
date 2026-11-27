import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export class Database {
  readonly sql: DatabaseSync;
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.sql = new DatabaseSync(path);
    this.sql.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS messages (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL, message_id TEXT NOT NULL,
        received_at INTEGER NOT NULL, alias TEXT NOT NULL, data TEXT NOT NULL,
        status TEXT NOT NULL, delivery_id TEXT,
        UNIQUE(conversation_id, message_id)
      );
      CREATE TABLE IF NOT EXISTS parts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_sequence INTEGER NOT NULL REFERENCES messages(sequence),
        fragment TEXT NOT NULL, state TEXT NOT NULL, batch_id TEXT
      );
      CREATE INDEX IF NOT EXISTS parts_pending ON parts(state, id);
      CREATE INDEX IF NOT EXISTS parts_message ON parts(message_sequence);
      CREATE TABLE IF NOT EXISTS batches (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, data TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', due_at INTEGER NOT NULL,
        action TEXT, error TEXT
      );
      CREATE INDEX IF NOT EXISTS batches_due ON batches(state, due_at);
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY, payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0, due_at INTEGER NOT NULL, error TEXT
      );
      CREATE TABLE IF NOT EXISTS summaries (
        conversation_id TEXT PRIMARY KEY, text TEXT NOT NULL DEFAULT '',
        through_part_id INTEGER NOT NULL DEFAULT 0, last_attempt_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS schedules (conversation_id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS aliases (
        conversation_id TEXT NOT NULL, sender_id TEXT NOT NULL, alias TEXT NOT NULL,
        PRIMARY KEY(conversation_id, sender_id)
      );
      CREATE TABLE IF NOT EXISTS cursors (source TEXT PRIMARY KEY, sequence INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS gaps (
        id INTEGER PRIMARY KEY, source TEXT NOT NULL, recorded_at INTEGER NOT NULL, reason TEXT NOT NULL
      );
      PRAGMA user_version = 1;
    `);
  }

  // 事务回调必须同步执行；不能在持有写锁时等待模型、网络或接入方。
  transaction<T>(fn: () => T): T {
    this.sql.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.sql.exec("COMMIT");
      return result;
    } catch (error) {
      this.sql.exec("ROLLBACK");
      throw error;
    }
  }
  close(): void {
    this.sql.close();
  }
  cursor(source: string): number | undefined {
    const row = this.sql.prepare("SELECT sequence FROM cursors WHERE source = ?").get(source);
    return row ? Number(row.sequence) : undefined;
  }
  saveCursor(source: string, sequence: number, reset = false): void {
    this.sql
      .prepare(
        `INSERT INTO cursors VALUES (?, ?) ON CONFLICT(source)
      DO UPDATE SET sequence = ${reset ? "excluded.sequence" : "max(sequence, excluded.sequence)"}`,
      )
      .run(source, sequence);
  }
  recordGap(source: string, reason: string, now: number): void {
    this.sql
      .prepare("INSERT INTO gaps(source, recorded_at, reason) VALUES (?, ?, ?)")
      .run(source, now, reason);
  }
}
