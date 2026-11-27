import type { Action, Part } from "./domain.js";
import type { Database } from "./storage/database.js";

export const timing = {
  hot: { interval: 0, quiet: 80, cap: 250 },
  warm: { interval: 1000, quiet: 200, cap: 600 },
  cooling: { interval: 3000, quiet: 500, cap: 1500 },
  cold: { interval: 10_000, quiet: 1000, cap: 2000 },
  dormant: { interval: 30_000, quiet: 1500, cap: 3000 },
} as const;
type Temperature = keyof typeof timing;
const levels: Temperature[] = ["hot", "warm", "cooling", "cold", "dormant"];
interface Schedule {
  level: Temperature;
  relevance: number;
  wakes: number;
  skips: number;
  lastRelatedAt: number;
  hotUntil: number;
  lastStartAt: number | null;
  drainThrough: number;
  members: Record<string, number>;
  window?: { firstId: number; quiet: number; capAt: number; intervalAt: number; ready: boolean };
}

export class Scheduler {
  constructor(private readonly db: Database) {}
  private read(id: string, now: number): Schedule {
    const row = this.db.sql.prepare("SELECT data FROM schedules WHERE conversation_id = ?").get(id);
    return row
      ? (JSON.parse(String(row.data)) as Schedule)
      : {
          level: "warm",
          relevance: 0.35,
          wakes: 0,
          skips: 0,
          lastRelatedAt: now,
          hotUntil: 0,
          lastStartAt: null,
          drainThrough: 0,
          members: {},
        };
  }
  private save(id: string, state: Schedule): void {
    this.db.sql
      .prepare(
        "INSERT INTO schedules VALUES (?, ?) ON CONFLICT(conversation_id) DO UPDATE SET data = excluded.data",
      )
      .run(id, JSON.stringify(state));
  }
  related(id: string, member: string | undefined, now: number): void {
    const state = this.read(id, now);
    state.lastRelatedAt = now;
    if (member) state.members[member] = now + 90_000;
    if (state.level === "dormant") state.level = "warm";
    this.save(id, state);
  }
  ready(id: string, pending: Part[], now: number): boolean {
    const first = pending[0];
    const last = pending.at(-1);
    if (!first || !last) return false;
    const state = this.read(id, now);
    for (const [member, until] of Object.entries(state.members))
      if (until <= now) delete state.members[member];
    if (now - state.lastRelatedAt >= 300_000) state.level = "dormant";
    const memberHot = pending.some((p) => (state.members[p.message.sender_id] ?? 0) > now);
    const speed = timing[memberHot || state.hotUntil > now ? "hot" : state.level];
    const proposed = {
      firstId: first.partId,
      quiet: speed.quiet,
      capAt: first.receivedAt + speed.cap,
      intervalAt: state.lastStartAt === null ? 0 : state.lastStartAt + speed.interval,
      ready: false,
    };
    if (!state.window || state.window.firstId !== first.partId) state.window = proposed;
    else {
      // 升温可以提前已有批次；降温不能把已经安排好的截止时间往后推。
      state.window.quiet = Math.min(state.window.quiet, proposed.quiet);
      state.window.capAt = Math.min(state.window.capAt, proposed.capAt);
      state.window.intervalAt = Math.min(state.window.intervalAt, proposed.intervalAt);
    }
    const window = state.window;
    const due = Math.max(window.intervalAt, Math.min(last.receivedAt + window.quiet, window.capAt));
    window.ready ||= now >= due || first.partId <= state.drainThrough;
    this.save(id, state);
    return window.ready;
  }
  started(id: string, pendingTail: number, now: number): void {
    const state = this.read(id, now);
    state.lastStartAt = now;
    state.drainThrough = Math.max(state.drainThrough, pendingTail);
    delete state.window;
    this.save(id, state);
  }
  result(id: string, action: Action, now: number): void {
    const state = this.read(id, now);
    state.relevance = state.relevance * 0.75 + (action === "wake" ? 0.25 : 0);
    state.wakes = action === "wake" ? state.wakes + 1 : 0;
    state.skips = action === "skip" ? state.skips + 1 : 0;
    if (action === "wake") state.lastRelatedAt = now;
    const target: Temperature =
      state.relevance >= 0.6
        ? "hot"
        : state.relevance >= 0.3
          ? "warm"
          : state.relevance >= 0.1
            ? "cooling"
            : "cold";
    const currentIndex = levels.indexOf(state.level);
    if (levels.indexOf(target) < currentIndex) state.level = target;
    if (state.wakes >= 2) {
      state.level = "hot";
      state.hotUntil = now + 30_000;
    }
    if (
      levels.indexOf(target) > currentIndex &&
      state.skips >= 3 &&
      now - state.lastRelatedAt >= 30_000 &&
      now >= state.hotUntil
    ) {
      state.level = levels[Math.min(currentIndex + 1, levels.length - 1)]!;
      state.skips = 0;
    }
    this.save(id, state);
  }
}
