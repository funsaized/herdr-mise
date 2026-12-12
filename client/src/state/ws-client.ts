import { decodeFeedEvent } from "./feed-decoder";
import type { AppMode as FeedMode } from "../../../protocol/generated/agent-state-event";
import {
  nativeScheduler,
  type AgentStore,
  type ClientDisconnectReason,
  type SourceFailure,
} from "./store";

export interface SocketLike {
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  close(): void;
}
type SocketFactory = (url: string) => SocketLike | WebSocket;

export class AgentWebSocketClient {
  private socket: Pick<SocketLike, "close"> | null = null;
  // The socket has either a deadline or a pending retry, never both.
  private timer: unknown = null;
  private generation = 0;
  private invalidMessages = 0;
  private recoveringRejectedState = false;
  private lastValidFrameAt: number | null = null;
  private countBytes?: (raw: string) => void;
  constructor(
    private url: string,
    private store: AgentStore,
    private factory: SocketFactory = (url) => new WebSocket(url),
    private scheduler = nativeScheduler,
  ) {}
  measureBytes(report: (count: number) => void) {
    const encoder = new TextEncoder();
    this.countBytes = (raw) => report(encoder.encode(raw).byteLength);
    return () => {
      this.countBytes = undefined;
    };
  }
  start() {
    if (this.timer === null) this.connect();
  }
  stop() {
    this.disconnect();
    this.recoveringRejectedState = false;
  }
  private disconnect() {
    this.generation++;
    this.scheduler.clearTimeout(this.timer);
    this.timer = null;
    this.socket?.close();
    this.socket = null;
  }
  private connect() {
    const generation = this.generation;
    // Only a snapshot on this connection unlocks deltas and heartbeats.
    let mode: FeedMode | undefined;
    const lose = (
      reason: ClientDisconnectReason = null,
      failure?: SourceFailure,
    ) => {
      if (generation !== this.generation) return;
      this.disconnect();
      this.timer = this.scheduler.setTimeout(() => this.connect(), 1_000);
      this.store.setDisconnected(
        this.lastValidFrameAt ?? this.scheduler.now(),
        reason,
        failure,
      );
    };
    const watch = () => {
      if (generation !== this.generation) return;
      this.scheduler.clearTimeout(this.timer);
      this.timer = this.scheduler.setTimeout(lose, 2_900);
    };
    let socket;
    try {
      socket = this.socket = this.factory(this.url);
    } catch {
      lose();
      return;
    }
    socket.onopen = watch;
    socket.onmessage = ({ data }: { data: unknown }) => {
      if (generation !== this.generation || typeof data !== "string") return;
      this.countBytes?.(data);
      const outcome = decodeFeedEvent(data);
      if (outcome.kind === "noise") return;
      if (
        outcome.kind === "rejected" ||
        (outcome.event.type === "delta" && mode && mode !== outcome.event.mode)
      ) {
        this.invalidMessages = Math.min(
          this.invalidMessages + 1,
          Number.MAX_SAFE_INTEGER,
        );
        const incompatible = this.recoveringRejectedState;
        this.recoveringRejectedState = true;
        lose(incompatible ? "incompatibleFeed" : null);
        return;
      }
      const parsed = outcome.event;
      if (parsed.type === "snapshot") {
        this.recoveringRejectedState = false;
        if (parsed.mode === "live" && parsed.sourceStatus !== "connected") {
          lose(null, parsed);
          return;
        }
        mode = parsed.mode;
      }
      if (!mode) return;
      this.lastValidFrameAt = this.scheduler.now();
      this.store.apply(parsed);
      watch();
    };
    socket.onerror = socket.onclose = () => lose();
    watch();
  }
  diagnostics() {
    return { invalidMessages: this.invalidMessages };
  }
}
