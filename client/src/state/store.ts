import type {
  AgentRecord,
  AgentStateEvent,
  AppMode as FeedMode,
  SourceDiagnostic,
  SourceStatus,
  WorkspaceRecord,
} from "../../../protocol/generated/agent-state-event";
import type { ThemeChoice } from "../theme/theme";
import { loadSettings, saveSettings } from "./settings-storage";
import { ServiceRecap } from "./recap";

export type AppMode = FeedMode | "empty" | "disconnected" | "connecting";
export type SourceFailure = Pick<
  Extract<AgentStateEvent, { type: "snapshot" }>,
  "sourceStatus" | "sourceDiagnostic"
>;
export type ClientDisconnectReason =
  | "incompatibleFeed"
  | "sourceUnavailable"
  | null;
export const HISTORY_LIMIT = 256;
export const BOARD_LIMIT = 50;
export interface Settings {
  sound: boolean;
  desktopNotifications: boolean;
  atmosphere: boolean;
  doneTimeoutMs: number;
  escalationFastMs: number;
  escalationVignetteMs: number;
  theme: ThemeChoice;
}
export function escalationStage(elapsed: number, settings: Settings) {
  if (elapsed >= settings.escalationVignetteMs) return 2;
  if (elapsed >= settings.escalationFastMs) return 1;
  return 0;
}

// Herdr identifies a terminal with a string. Each finished session gets a
// local number, so a reopened terminal can never select an old session.
export type SelectionId = AgentRecord["id"] | BoardEntry["id"];
type ObservedState = AgentRecord["state"] | "unknown";

function observationOf(agent: AgentRecord): ObservedState {
  return agent.stateKnown === false ? "unknown" : agent.state;
}

export interface BoardEntry {
  id: number;
  sourceId: string;
  name: string;
  accentIndex: number;
  session: AgentRecord["session"];
  endedAt: number;
  finalState: ObservedState;
}
export interface StatePeriod {
  state: ObservedState | "gap";
  startedAt: number;
}
export interface ObservedAgent extends AgentRecord {
  // Local receipt time of this plated visit. Revealing it cancels clearing.
  clearing: { since: number } | "cleared" | null;
  answerReceivedUntil: number | null;
  // An older authoritative timestamp may correct the displayed wait. Seeing
  // the old value again must not restart history or the local done timer.
  latestPeriodAt: number;
  history: readonly StatePeriod[];
}
export interface StoreSnapshot {
  agents: ReadonlyMap<string, ObservedAgent>;
  visibleAgents: ReadonlyMap<string, ObservedAgent>;
  blocked: readonly ObservedAgent[];
  board: readonly BoardEntry[];
  feedMode: FeedMode;
  count: number;
  hiddenDone: number;
  working: number;
  plated: number;
  unknown: number;
  blockedElsewhere: number;
  oldestBlockedAt: number | null;
  mode: AppMode;
  sourceStatus: SourceStatus;
  sourceDiagnostic: SourceDiagnostic | null;
  disconnectReason: ClientDisconnectReason;
  selectedId: SelectionId | null;
  scope: (WorkspaceRecord & { unavailable?: true }) | null;
  workspaces: readonly WorkspaceRecord[];
  settings: Settings;
}
export type StoreEvent =
  | { type: "cleared"; agentIds: readonly string[] }
  | { type: "reveal"; count: number }
  | {
      type: "state";
      agentId: string;
      from?: AgentRecord["state"];
      to: AgentRecord["state"];
    };
export type StoreChange =
  | { type: "kitchen" }
  | { type: "station"; agentId: string }
  | { type: "session" };
type Listener<T> = (value: T) => void;
export interface Scheduler {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(id: unknown): void;
}
export const nativeScheduler: Scheduler = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id as number),
};
export const defaultSettings: Settings = {
  sound: false,
  desktopNotifications: false,
  atmosphere: true,
  doneTimeoutMs: 600_000,
  escalationFastMs: 60_000,
  escalationVignetteMs: 300_000,
  theme: "system",
};

function enteredAt(agent: AgentRecord) {
  const stamp = Date.parse(agent.stateEnteredAt);
  return Number.isFinite(stamp) ? stamp : Infinity;
}

// Terminal IDs are opaque. Match Rust's Unicode order even for non-BMP IDs,
// so language settings cannot change which waiting cook B selects.
function compareIds(a: string, b: string) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const order = a.codePointAt(i)! - b.codePointAt(i)!;
    if (order) return order;
  }
  return a.length - b.length;
}

export class AgentStore {
  private recap = new ServiceRecap();
  recapSummary(scope: string | null | undefined, now = this.scheduler.now()) {
    return this.recap.summary(scope, now);
  }
  private agents = new Map<string, ObservedAgent>();
  private board: BoardEntry[] = [];
  private mode: AppMode = "connecting";
  private feedMode: FeedMode = "live";
  private sourceStatus: SourceStatus = "connected";
  private sourceDiagnostic: SourceDiagnostic | null = null;
  private disconnectReason: ClientDisconnectReason = null;
  private selectedId: SelectionId | null = null;
  private workspaces: WorkspaceRecord[] = [];
  private scope: StoreSnapshot["scope"] = null;
  private settings: Settings;
  private updatedAt: number | null = null;
  private changeListeners = new Set<Listener<StoreChange>>();
  private eventListeners = new Set<Listener<StoreEvent>>();
  private view: StoreSnapshot;
  private lastLifetime = 0;
  private clearTimer?: { at: number; timer: unknown };
  constructor(
    private scheduler: Scheduler = nativeScheduler,
    settings: Partial<Settings> = {},
    private settingsStorage: Pick<Storage, "getItem" | "setItem"> | null = null,
  ) {
    this.settings = {
      ...loadSettings(settingsStorage, defaultSettings),
      ...settings,
    };
    this.view = this.project();
  }
  // One roster for React and Pixi. Session counters and progress update the
  // same cooks in place. They don't replace the roster or its waiting order.
  snapshot = () => this.view;
  get lastUpdateAt() {
    return this.updatedAt;
  }
  private inScope(agent: Pick<AgentRecord, "workspaceId">) {
    return this.scope === null || agent.workspaceId === this.scope.id;
  }
  private project(): StoreSnapshot {
    let visible =
      this.scope === null ? this.agents : new Map<string, ObservedAgent>();
    const blocked: ObservedAgent[] = [];
    let nextClear = Infinity,
      hiddenDone = 0,
      working = 0,
      plated = 0,
      unknown = 0,
      blockedElsewhere = 0,
      oldestBlockedAt: number | null = null;
    for (const agent of this.agents.values()) {
      if (agent.clearing && agent.clearing !== "cleared")
        nextClear = Math.min(
          nextClear,
          agent.clearing.since + this.settings.doneTimeoutMs,
        );
      const waiting = agent.stateKnown !== false && agent.state === "blocked";
      if (waiting)
        oldestBlockedAt = Math.min(
          oldestBlockedAt ?? Infinity,
          enteredAt(agent),
        );
      if (!this.inScope(agent)) {
        if (waiting) blockedElsewhere++;
        continue;
      }
      if (agent.clearing === "cleared") {
        hiddenDone++;
        if (visible === this.agents) visible = new Map(this.agents);
        visible.delete(agent.id);
      } else if (visible !== this.agents) visible.set(agent.id, agent);
      if (agent.stateKnown === false) unknown++;
      else
        switch (agent.state) {
          case "working":
            working++;
            break;
          case "blocked":
            blocked.push(agent);
            break;
          case "done":
            plated++;
            break;
          case "idle":
          case "ended":
            break;
          default:
            agent.state satisfies never;
        }
    }
    this.scheduleClear(nextClear);
    blocked.sort(
      (a, b) =>
        (a.stateEnteredAt === b.stateEnteredAt
          ? 0
          : enteredAt(a) - enteredAt(b)) || compareIds(a.id, b.id),
    );
    return {
      agents: this.agents,
      visibleAgents: visible,
      blocked,
      board: this.board,
      feedMode: this.feedMode,
      count: visible.size + hiddenDone,
      hiddenDone,
      working,
      plated,
      unknown,
      blockedElsewhere,
      oldestBlockedAt,
      mode: this.mode,
      sourceStatus: this.sourceStatus,
      sourceDiagnostic: this.sourceDiagnostic,
      disconnectReason: this.disconnectReason,
      selectedId: this.selectedId,
      scope: this.scope,
      workspaces: this.workspaces,
      settings: this.settings,
    };
  }
  subscribe = (listener: Listener<StoreChange>) => {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  };
  onEvent(listener: Listener<StoreEvent>) {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }
  select(id: SelectionId | null) {
    if (this.selectedId === id) return;
    this.selectedId = id;
    this.publish();
  }
  private workspace(id: string, label = id): StoreSnapshot["scope"] {
    // A missing workspace may only retain a label seen for this same ID.
    return (
      this.workspaces.find((item) => item.id === id) ?? {
        id,
        label,
        unavailable: true,
      }
    );
  }
  selectWorkspace(id: string | null) {
    if ((this.scope?.id ?? null) === id) return;
    this.scope = id === null ? null : this.workspace(id);
    this.pruneInvisibleSelection();
    this.publish();
  }
  revealCleared() {
    let count = 0;
    for (const agent of this.agents.values())
      if (agent.clearing === "cleared" && this.inScope(agent)) {
        agent.clearing = null;
        count++;
      }
    if (!count) return;
    this.emitEvent({ type: "reveal", count });
    this.publish();
  }
  setSettings(patch: Partial<Settings>) {
    this.settings = { ...this.settings, ...patch };
    saveSettings(this.settingsStorage, this.settings);
    this.publish();
  }
  setDisconnected(
    lastValidFrameAt = this.scheduler.now(),
    reason: ClientDisconnectReason = null,
    failure?: SourceFailure,
  ) {
    this.recap.gap();
    const nextReason = failure
      ? "sourceUnavailable"
      : (reason ?? this.disconnectReason);
    const sourceChanged =
      failure &&
      (this.sourceStatus !== failure.sourceStatus ||
        this.sourceDiagnostic !== (failure.sourceDiagnostic ?? null));
    if (failure) {
      this.sourceStatus = failure.sourceStatus;
      this.sourceDiagnostic = failure.sourceDiagnostic ?? null;
    }
    let historyChanged = false;
    for (const [id, agent] of this.agents) {
      if (agent.history.at(-1)?.state !== "gap") {
        historyChanged = true;
        const gap: StatePeriod = { state: "gap", startedAt: lastValidFrameAt };
        this.agents.set(id, {
          ...agent,
          answerReceivedUntil: null,
          history: [...agent.history, gap].slice(-HISTORY_LIMIT),
        });
      }
    }
    if (
      sourceChanged ||
      historyChanged ||
      this.mode !== "disconnected" ||
      this.disconnectReason !== nextReason
    ) {
      this.mode = "disconnected";
      this.disconnectReason = nextReason;
      this.publish();
    }
  }
  apply(event: AgentStateEvent) {
    if (event.type === "heartbeat") return;
    let change: StoreChange = { type: "kitchen" };
    const modeChanged =
      event.type === "snapshot" && event.mode !== this.feedMode;
    if (modeChanged) {
      this.agents.clear();
      this.board = [];
      this.selectedId = null;
      this.scope = null;
    }
    this.feedMode = event.mode;
    this.updatedAt = this.scheduler.now();
    this.recap.apply(event, this.updatedAt);
    if (event.type === "snapshot") {
      const diagnostic = event.sourceDiagnostic ?? null;
      let redraw =
        this.mode !== event.mode ||
        this.sourceStatus !== event.sourceStatus ||
        this.sourceDiagnostic !== diagnostic;
      this.disconnectReason = null;
      this.sourceStatus = event.sourceStatus;
      this.sourceDiagnostic = diagnostic;
      const workspaces = event.workspaces ?? [];
      if (!sameWorkspaces(this.workspaces, workspaces)) {
        this.workspaces = workspaces;
        if (this.scope)
          this.scope = this.workspace(this.scope.id, this.scope.label);
        redraw = true;
      }
      const incoming = new Set(event.agents.map((agent) => agent.id));
      for (const id of this.agents.keys())
        if (!incoming.has(id)) {
          this.remove(id);
          redraw = true;
        }
      for (const agent of event.agents) {
        if (this.upsert(agent, this.updatedAt).type !== "session")
          redraw = true;
      }
      if (!redraw) change = { type: "session" };
    } else if (event.operation === "upsert")
      change = this.upsert(event.agent, this.updatedAt);
    else {
      this.remove(event.agentId);
    }
    this.pruneInvisibleSelection();
    this.mode =
      this.agents.size === 0 &&
      event.mode === "live" &&
      this.sourceStatus === "connected"
        ? "empty"
        : event.mode;
    this.publish(change);
  }
  destroy() {
    this.scheduleClear(Infinity);
    this.changeListeners.clear();
    this.eventListeners.clear();
  }
  private upsert(agent: AgentRecord, now: number): StoreChange {
    const prior = this.agents.get(agent.id);
    if (agent.state === "ended") {
      this.end(agent, now);
      return { type: "kitchen" };
    }
    // Unknown records stay at prep regardless of the placeholder on the wire.
    if (agent.stateKnown === false)
      agent = { ...agent, state: "idle", progress: null };
    const previous = prior?.history.at(-1);
    // The visible workspace and waiting queue point to this same cook. A
    // counter update changes neither membership nor ordering.
    if (
      prior &&
      previous?.state !== "gap" &&
      prior.state === agent.state &&
      prior.stateKnown === agent.stateKnown &&
      prior.stateEnteredAt === agent.stateEnteredAt &&
      prior.name === agent.name &&
      prior.paneId === agent.paneId &&
      prior.agentKind === agent.agentKind &&
      prior.workspaceId === agent.workspaceId &&
      prior.workspace === agent.workspace
    ) {
      const redraw =
        prior.progress !== agent.progress ||
        prior.accentIndex !== agent.accentIndex;
      Object.assign(prior, agent);
      return redraw
        ? { type: "station", agentId: agent.id }
        : { type: "session" };
    }
    const stateChanged = prior?.state !== agent.state,
      observedState = observationOf(agent),
      stamp = enteredAt(agent),
      newPeriod = stateChanged || stamp > prior.latestPeriodAt,
      observation: StatePeriod = { state: observedState, startedAt: now };
    const history = !prior
      ? [observation]
      : newPeriod || previous?.state !== observedState
        ? [...prior.history, observation].slice(-HISTORY_LIMIT)
        : prior.history;
    const answerReceivedUntil =
      previous?.state === "blocked" &&
      agent.state === "working" &&
      agent.stateKnown !== false
        ? now + 2_000
        : agent.state === "working"
          ? (prior?.answerReceivedUntil ?? null)
          : null;
    this.agents.set(agent.id, {
      ...agent,
      clearing: newPeriod
        ? agent.state === "done"
          ? { since: now }
          : null
        : prior.clearing,
      answerReceivedUntil,
      latestPeriodAt: newPeriod ? stamp : prior.latestPeriodAt,
      history,
    });
    if (stateChanged)
      this.emitEvent({
        type: "state",
        agentId: agent.id,
        from: prior?.state,
        to: agent.state,
      });
    return { type: "kitchen" };
  }
  // One wakeup for the whole kitchen, including cooks outside the current scope.
  private scheduleClear(at: number) {
    if ((this.clearTimer?.at ?? Infinity) === at) return;
    if (this.clearTimer) this.scheduler.clearTimeout(this.clearTimer.timer);
    this.clearTimer = undefined;
    if (at === Infinity) return;
    const timer = this.scheduler.setTimeout(
      () => {
        if (this.clearTimer?.timer !== timer) return;
        this.clearTimer = undefined;
        const cutoff =
          Math.max(at, this.scheduler.now()) - this.settings.doneTimeoutMs;
        const agentIds: string[] = [];
        for (const agent of this.agents.values()) {
          const pending = agent.clearing;
          if (!pending || pending === "cleared" || pending.since > cutoff)
            continue;
          agent.clearing = "cleared";
          if (this.selectedId === agent.id) this.selectedId = null;
          if (this.inScope(agent)) agentIds.push(agent.id);
        }
        if (agentIds.length) this.emitEvent({ type: "cleared", agentIds });
        this.publish();
      },
      Math.max(0, at - this.scheduler.now()),
    );
    this.clearTimer = { at, timer };
  }
  private end(agent: AgentRecord, now: number) {
    const prior = this.agents.get(agent.id);
    let existing: BoardEntry | undefined;
    if (!prior)
      for (const entry of this.board)
        if (entry.sourceId === agent.id) existing = entry;
    this.remove(agent.id);
    const entry: BoardEntry = {
      id: existing?.id ?? ++this.lastLifetime,
      sourceId: agent.id,
      name: agent.name,
      accentIndex: agent.accentIndex,
      session: agent.session,
      endedAt: existing?.endedAt ?? now,
      finalState: prior
        ? observationOf(prior)
        : (existing?.finalState ?? "ended"),
    };
    if (existing) {
      this.board = this.board.map((item) => (item === existing ? entry : item));
    } else {
      if (
        this.board.length === BOARD_LIMIT &&
        this.board[0]?.id === this.selectedId
      )
        this.selectedId = null;
      this.board = [...this.board, entry].slice(-BOARD_LIMIT);
    }
  }
  private remove(id: string) {
    this.agents.delete(id);
    if (this.selectedId === id) this.selectedId = null;
  }
  private pruneInvisibleSelection() {
    if (typeof this.selectedId !== "string" || this.scope === null) return;
    const agent = this.agents.get(this.selectedId);
    if (agent && agent.workspaceId !== this.scope.id) this.selectedId = null;
  }
  private publish(change: StoreChange = { type: "kitchen" }) {
    if (change.type === "kitchen") this.view = this.project();
    for (const listener of this.changeListeners) listener(change);
  }
  private emitEvent(event: StoreEvent) {
    for (const listener of this.eventListeners) listener(event);
  }
}
function sameWorkspaces(
  a: readonly WorkspaceRecord[],
  b: readonly WorkspaceRecord[],
) {
  return (
    a === b ||
    (a.length === b.length &&
      a.every(
        (item, index) =>
          item.id === b[index]?.id && item.label === b[index]?.label,
      ))
  );
}
