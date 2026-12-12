import { semanticStationNames } from "../state/semantic-stations";
import {
  nativeScheduler,
  escalationStage,
  type Settings,
  type ObservedAgent,
  type AgentStore,
  type StoreEvent,
  type StatePeriod,
} from "../state/store";

import { bellAudio } from "../sound/bell";
import { TabAttention } from "./offscreen-attention";

const BURST_MS = 100;
type Wait = { stage: number; notify: boolean };
type StateEvent = Extract<StoreEvent, { type: "state" }>;

export class StateAnnouncementController {
  private pending = new Map<string, StateEvent>();
  private tab: TabAttention;
  private waits = new Map<StatePeriod, Wait>();
  private priorSettings: Settings;
  private desktop = false;
  private reminder: unknown = null;
  private burst: unknown = null;
  private unsubscribe: () => void;
  private stopEvents: () => void;

  constructor(
    private store: AgentStore,
    private announce: (message: string) => void,
    private scheduler = nativeScheduler,
    onDeliveryFailure?: (failed: boolean) => void,
  ) {
    this.tab = new TabAttention(onDeliveryFailure);
    this.priorSettings = store.snapshot().settings;
    this.stopEvents = store.onEvent((event) => this.onEvent(event));
    this.unsubscribe = store.subscribe((change) => {
      if (change.type === "kitchen") this.reconcile();
    });
    document.addEventListener("visibilitychange", this.reconcile);
    document.addEventListener("click", this.prepareBell);
    document.addEventListener("keydown", this.prepareBell);
    this.reconcile();
  }

  destroy() {
    this.unsubscribe();
    this.stopEvents();
    this.scheduler.clearTimeout(this.reminder);
    this.scheduler.clearTimeout(this.burst);
    document.removeEventListener("visibilitychange", this.reconcile);
    document.removeEventListener("click", this.prepareBell);
    document.removeEventListener("keydown", this.prepareBell);
    this.tab.destroy();
  }

  // A saved preference survives a reload. Browser audio permission may still
  // require a gesture in the new document.
  private prepareBell = () => {
    if (this.priorSettings.sound) void bellAudio.resume();
  };

  // A local observation is unique even if a terminal ID is reused. The bell
  // and desktop alerts share its deadlines independently of animation frames.
  private reconcile = () => {
    const snapshot = this.store.snapshot(),
      { settings } = snapshot;
    this.tab.render(snapshot);
    this.scheduler.clearTimeout(this.reminder);
    this.reminder = null;

    const changed =
      settings.escalationFastMs !== this.priorSettings.escalationFastMs ||
      settings.escalationVignetteMs !== this.priorSettings.escalationVignetteMs;
    const desktop = this.tab.canNotify(snapshot);
    const notify = desktop && this.desktop && !changed;
    const sound = settings.sound && snapshot.mode === "live";
    const audible = sound && this.priorSettings.sound && !changed;
    this.desktop = desktop;
    this.priorSettings = settings;
    if (!notify) this.tab.close();
    if (!desktop && !sound) {
      this.waits.clear();
      return;
    }

    const now = this.scheduler.now(),
      next = new Map<StatePeriod, Wait>();
    let delay = Infinity;
    let ring = false;
    for (const agent of snapshot.agents.values()) {
      const period = agent.history.at(-1);
      if (period?.state !== "blocked") continue;
      const elapsed = now - period.startedAt;
      const last = this.waits.get(period);
      const stage = Math.max(
        changed ? 0 : (last?.stage ?? 0),
        escalationStage(elapsed, settings),
      );
      const due = !last || stage > last.stage;
      const pending = notify && (due || last.notify);
      next.set(period, { stage, notify: pending });
      if (pending) this.scheduleBurst();
      if (audible && due) ring = true;
      if (stage < 2)
        delay = Math.min(
          delay,
          (stage ? settings.escalationVignetteMs : settings.escalationFastMs) -
            elapsed,
        );
    }
    this.waits = next;
    if (Number.isFinite(delay))
      this.reminder = this.scheduler.setTimeout(this.reconcile, delay);
    if (ring) bellAudio.ding();
  };

  private scheduleBurst() {
    if (this.burst === null)
      this.burst = this.scheduler.setTimeout(() => this.flush(), BURST_MS);
  }

  private onEvent(event: StoreEvent) {
    if (event.type === "reveal") {
      this.announce(
        `${event.count} plated cook${event.count === 1 ? "" : "s"} revealed`,
      );
      return;
    }
    if (event.type === "cleared") {
      const ids = event.agentIds;
      const label =
        ids.length === 1
          ? semanticStationNames([
              ...this.store.snapshot().agents.values(),
            ]).get(ids[0]!)
          : `${ids.length} plated cooks`;
      if (label) this.announce(`${label} cleared from the kitchen`);
      return;
    }
    if (event.type !== "state" || event.from === undefined) return;
    this.pending.set(event.agentId, event);
    this.scheduleBurst();
  }

  private flush() {
    this.burst = null;
    const snapshot = this.store.snapshot();
    let count = 0,
      stage = 0;
    for (const wait of this.waits.values()) {
      if (!wait.notify) continue;
      wait.notify = false;
      count++;
      stage = Math.max(stage, wait.stage);
    }
    if (count && this.tab.canNotify(snapshot)) this.tab.notify(count, stage);
    if (!this.pending.size) return;
    const stationNames = semanticStationNames([...snapshot.agents.values()]);
    const transitions = [...this.pending.values()].filter((event) => {
      const agent = snapshot.agents.get(event.agentId);
      return agent?.history.at(-1)?.state === event.to;
    });
    this.pending.clear();
    if (transitions.length === 0) return;
    if (transitions.length === 1) {
      const event = transitions[0]!,
        agent = snapshot.agents.get(event.agentId)!;
      this.announce(
        `${stationNames.get(event.agentId) ?? agent.name} ${event.to}${event.to === "blocked" ? ", just now" : ""}`,
      );
      return;
    }
    const blocked = transitions.flatMap((event) => {
      const agent = snapshot.agents.get(event.agentId);
      return event.to === "blocked" && agent?.state === "blocked"
        ? [agent]
        : [];
    });
    if (blocked.length > 0) {
      this.announce(blockedSummary(blocked, stationNames));
      return;
    }
    this.announce(
      `${transitions.length} agent state changes. Use Agent stations to review.`,
    );
  }
}

function blockedSummary(
  agents: readonly ObservedAgent[],
  stationNames: ReadonlyMap<string, string>,
) {
  const count = agents.length,
    names = agents
      .slice(0, 2)
      .map((agent) => stationNames.get(agent.id) ?? agent.name);
  const identities =
    count === 1
      ? names[0]
      : count === 2
        ? `${names[0]} and ${names[1]}`
        : `${names.join(", ")}, and ${count - 2} more`;
  return `${count} agent${count === 1 ? "" : "s"} blocked: ${identities}. Use Agent stations to open details.`;
}
