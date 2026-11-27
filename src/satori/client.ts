import type { Config } from "../config.js";
import type { Log } from "../domain.js";
import type { Kairos } from "../engine.js";
import type { Database } from "../storage/database.js";
import { eventSchema, normalizeEvent } from "./normalize.js";
import { ReferenceResolver } from "./references.js";

const op = { event: 0, ping: 1, pong: 2, identify: 3, ready: 4 } as const;
export class SatoriClient {
  private socket?: WebSocket;
  private heartbeat?: ReturnType<typeof setInterval>;
  private handshake?: ReturnType<typeof setTimeout>;
  private reconnect?: ReturnType<typeof setTimeout>;
  private referencesTimer?: ReturnType<typeof setInterval>;
  private readonly references: ReferenceResolver;
  private stopped = true;
  private reconnectAttempts = 0;

  constructor(
    private readonly config: Config["satori"],
    private readonly token: string | undefined,
    private readonly engine: Kairos,
    private readonly db: Database,
    private readonly log: Log,
  ) {
    this.references = new ReferenceResolver(config, token, engine, log);
  }
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.referencesTimer = setInterval(() => this.references.pump(), 1000);
    this.connect();
  }
  private connect(): void {
    if (this.stopped) return;
    const url = new URL(`${this.config.baseURL.replace(/\/$/, "")}/events`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    this.socket = socket;
    let lastPong = Date.now();
    let failed = false;
    const fail = (reason: string): void => {
      if (failed) return;
      failed = true;
      this.log("satori.disconnected", { reason });
      socket.close(4000, reason);
    };
    socket.addEventListener("open", () => {
      const cursor = this.db.cursor(this.config.source);
      socket.send(JSON.stringify({ op: op.identify, body: { token: this.token, sn: cursor } }));
      this.handshake = setTimeout(() => fail("ready-timeout"), 10_000);
      this.heartbeat = setInterval(() => {
        if (Date.now() - lastPong > this.config.heartbeatMs * 2) return fail("heartbeat-timeout");
        if (socket.readyState === WebSocket.OPEN)
          socket.send(JSON.stringify({ op: op.ping, body: {} }));
      }, this.config.heartbeatMs);
    });
    socket.addEventListener("message", (event) => {
      if (failed || this.stopped || this.socket !== socket) return;
      try {
        const payload = JSON.parse(String(event.data)) as { op: number; body?: unknown };
        if (payload.op === op.pong) lastPong = Date.now();
        else if (payload.op === op.ready) {
          clearTimeout(this.handshake);
          this.reconnectAttempts = 0;
          this.log("satori.ready", {
            source: this.config.source,
            resumeAfter: this.db.cursor(this.config.source),
          });
        } else if (payload.op === op.event) this.accept(payload.body);
      } catch {
        // 保存失败后停止处理这条连接，防止后续事件越过尚未落盘的消息推进序号。
        // 重连只使用数据库中的可靠进度，重复事件仍交给原去重入口。
        fail("invalid-or-unsaved-event");
      }
    });
    socket.addEventListener("error", () => this.log("satori.connection_error"));
    socket.addEventListener("close", (event) => {
      clearTimeout(this.handshake);
      clearInterval(this.heartbeat);
      if (this.stopped || this.socket !== socket) return;
      this.log("satori.closed", { code: event.code });
      const delay = Math.min(
        30_000,
        this.config.reconnectMs * 2 ** Math.min(this.reconnectAttempts++, 8),
      );
      this.reconnect = setTimeout(() => this.connect(), delay);
    });
  }
  private accept(raw: unknown): void {
    const event = eventSchema.parse(raw);
    const sequence = event.sn ?? event.id;
    if (sequence === undefined) throw new Error("Satori event has no sequence");
    const previous = this.db.cursor(this.config.source);
    const reset = previous !== undefined && sequence < previous;
    if (previous !== undefined && (reset || sequence > previous + 1)) {
      const reason = reset ? "event-sequence-regression" : "event-sequence-gap";
      this.db.recordGap(this.config.source, reason, Date.now());
      this.log("satori.history_gap", { reason, previous, received: sequence });
    }
    if (["message-created", "message", "send"].includes(event.type)) {
      const message = normalizeEvent(raw, this.config.source);
      const channel = (event.channel as { id?: string } | undefined)?.id;
      if (!this.config.channels || (channel && this.config.channels.includes(channel))) {
        this.engine.receive(message, { source: this.config.source, sequence, reset });
        this.references.pump();
        return;
      }
    }
    // Non-message events and intentionally excluded channels were still received successfully.
    this.db.transaction(() => this.db.saveCursor(this.config.source, sequence, reset));
  }
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.reconnect);
    clearTimeout(this.handshake);
    clearInterval(this.heartbeat);
    clearInterval(this.referencesTimer);
    this.socket?.close();
    await this.references.stop();
  }
}
