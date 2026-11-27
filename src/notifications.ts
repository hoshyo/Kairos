import { retryDelay, type Tuning } from "./config.js";
import type { Database } from "./storage/database.js";
import type { Log, Notification, OnTrigger } from "./domain.js";

export function httpTrigger(url: string, token?: string): OnTrigger {
  return async (notification, signal) => {
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        "Content-Type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(notification),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`Callback returned HTTP ${response.status}`);
  };
}

export class Notifications {
  private readonly inFlight = new Map<string, AbortController>();
  private readonly tasks = new Set<Promise<void>>();
  constructor(
    private readonly db: Database,
    private readonly send: OnTrigger,
    private readonly tuning: Tuning,
    private readonly log: Log,
    private readonly now: () => number,
  ) {}

  pump(): void {
    const rows = this.db.sql
      .prepare(
        "SELECT id, payload, attempts FROM deliveries WHERE state = 'pending' AND due_at <= ? ORDER BY due_at, rowid LIMIT ?",
      )
      .all(this.now(), this.tuning.notificationConcurrency + this.inFlight.size);
    for (const row of rows) {
      if (this.inFlight.size >= this.tuning.notificationConcurrency) break;
      const id = String(row.id);
      if (this.inFlight.has(id)) continue;
      const controller = new AbortController();
      this.inFlight.set(id, controller);
      const task = this.deliver(
        JSON.parse(String(row.payload)) as Notification,
        Number(row.attempts),
        controller,
      ).finally(() => {
        this.inFlight.delete(id);
        this.tasks.delete(task);
      });
      this.tasks.add(task);
    }
  }
  private async deliver(
    payload: Notification,
    attempts: number,
    controller: AbortController,
  ): Promise<void> {
    const started = this.now();
    const timer = setTimeout(
      () => controller.abort(new Error("Callback timed out")),
      this.tuning.notificationTimeoutMs,
    );
    try {
      // Race as well as passing a signal: an embedded callback may ignore cancellation.
      await Promise.race([
        this.send(payload, controller.signal),
        new Promise<never>((_, reject) =>
          controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
            once: true,
          }),
        ),
      ]);
      this.db.sql
        .prepare("UPDATE deliveries SET state = 'confirmed', error = NULL WHERE id = ?")
        .run(payload.delivery_id);
      this.log("notification.accepted", {
        id: payload.delivery_id,
        elapsedMs: this.now() - started,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Notification failed";
      this.db.sql
        .prepare(
          "UPDATE deliveries SET attempts = attempts + 1, due_at = ?, error = ? WHERE id = ?",
        )
        .run(this.now() + retryDelay(attempts, this.tuning), reason, payload.delivery_id);
      this.log("notification.retry", { id: payload.delivery_id, attempts: attempts + 1 });
    } finally {
      clearTimeout(timer);
    }
  }
  async stop(): Promise<void> {
    for (const controller of this.inFlight.values())
      controller.abort(new Error("Service stopping"));
    await Promise.allSettled(this.tasks);
  }
}
