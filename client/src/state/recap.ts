import type {
  AgentRecord,
  AgentStateEvent,
  AppMode,
} from "../../../protocol/generated/agent-state-event";

export const RECAP_LIMIT = 4096;
// One observation per state in a workspace. A gap stops its clock. A move
// starts a new local clock but carries the wait across workspaces.
type Observation = Pick<
  AgentRecord,
  "id" | "name" | "state" | "stateEnteredAt"
> & {
  workspaceId: string | null;
  label: string;
  startedAt: number;
  since: number | null;
  observedMs: number;
  priorMs: number;
  continued: boolean;
  moved: boolean;
  partial: boolean;
};
export type RecapRow = {
  id: string;
  name: string;
  workingMs: number;
  blockedMs: number;
  medianWaitMs: number | null;
  worstWaitMs: number | null;
  blockedOccurrences: number;
  plated: number;
  ended: number;
  partial: boolean;
};
export type RecapSummary = RecapRow & {
  startedAt: number | null;
  interrupted: boolean;
  truncated: boolean;
  agents: RecapRow[];
  workspaces: { id: string | null; label: string }[];
};
function duration(item: Observation, at: number) {
  return (
    item.observedMs + (item.since === null ? 0 : Math.max(0, at - item.since))
  );
}
const fresh = (id: string, name: string): RecapRow => ({
  id,
  name,
  workingMs: 0,
  blockedMs: 0,
  medianWaitMs: null,
  worstWaitMs: null,
  blockedOccurrences: 0,
  plated: 0,
  ended: 0,
  partial: false,
});

export class ServiceRecap {
  private closed: (Observation | null)[] = [];
  private current = new Map<string, Observation>();
  private anchor: number | null = null;
  private mode: AppMode | null = null;
  private truncated = false;
  private catalog = new Map<string, string>();

  private push(item: Observation | null) {
    if (this.closed.length === RECAP_LIMIT) {
      this.closed.shift();
      this.truncated = true;
    }
    this.closed.push(item);
  }

  private close(id: string, at: number, moved = false) {
    const item = this.current.get(id);
    if (!item) return;
    this.current.delete(id);
    item.observedMs = duration(item, at);
    item.since = null;
    item.moved = moved;
    this.push(item);
  }

  private record(agent: AgentRecord, at: number) {
    const { id, name, state, stateEnteredAt } = agent,
      old = this.current.get(id),
      workspaceId = agent.workspaceId ?? null,
      label =
        (agent.workspaceId === undefined
          ? undefined
          : this.catalog.get(agent.workspaceId)) ?? agent.workspace;
    if (state !== "ended" && agent.stateKnown === false) {
      if (old) old.partial = true;
      this.close(id, at);
      return;
    }
    const same =
      old?.state === state &&
      (old.stateEnteredAt === stateEnteredAt ||
        Date.parse(stateEnteredAt) <= Date.parse(old.stateEnteredAt));
    if (same && old.workspaceId === workspaceId) {
      old.name = name;
      old.label = label;
      old.since ??= at;
      return;
    }
    if (
      state === "ended" &&
      !old &&
      this.closed.some(
        (item) =>
          item?.state === "ended" &&
          item.id === id &&
          item.stateEnteredAt === stateEnteredAt,
      )
    )
      return;
    this.close(id, at, same);
    const item: Observation = {
      id,
      name,
      state,
      stateEnteredAt,
      workspaceId,
      label,
      startedAt: at,
      since: state === "ended" ? null : at,
      observedMs: 0,
      priorMs: same ? old.priorMs + old.observedMs : 0,
      continued: same,
      moved: false,
      partial: same && old.partial,
    };
    if (state === "ended") return this.push(item);
    if (this.current.size === RECAP_LIMIT) {
      this.current.delete(this.current.keys().next().value!);
      this.truncated = true;
    }
    this.current.set(id, item);
  }

  gap() {
    if (this.anchor === null && this.closed.at(-1) === null) return;
    if (this.anchor !== null) {
      for (const item of this.current.values()) {
        item.observedMs = duration(item, this.anchor);
        item.since = null;
        item.partial = true;
      }
      this.anchor = null;
    }
    this.push(null);
  }

  apply(event: AgentStateEvent, now: number) {
    if (event.type === "heartbeat") return;
    if (this.mode !== null && this.mode !== event.mode)
      Object.assign(this, new ServiceRecap());
    this.mode = event.mode;
    if (event.type === "snapshot") {
      if (event.mode === "live" && event.sourceStatus !== "connected") {
        this.gap();
        return;
      }
      this.catalog = new Map(
        (event.workspaces ?? []).map((w) => [w.id, w.label]),
      );
      const ids = new Set(event.agents.map((agent) => agent.id));
      for (const id of this.current.keys())
        if (!ids.has(id)) this.close(id, now);
      for (const agent of event.agents) this.record(agent, now);
    } else {
      if (this.anchor === null) return;
      if (event.operation === "upsert") this.record(event.agent, now);
      else this.close(event.agentId, now);
    }
    this.anchor = now;
  }
  summary(scope: string | null | undefined, now: number): RecapSummary {
    const rows = new Map<string, RecapRow>(),
      waits = new Map<string, number[]>(),
      workspaces = new Map<string | null, string>();
    const all = fresh("", "All");
    let interrupted = false;
    let scopedStart: number | null = null;
    for (const item of [...this.closed, ...this.current.values()]) {
      if (!item) {
        interrupted = true;
        continue;
      }
      workspaces.set(
        item.workspaceId,
        (item.workspaceId === null
          ? undefined
          : this.catalog.get(item.workspaceId)) ?? item.label,
      );
      if (
        scope !== null &&
        (scope === undefined
          ? item.workspaceId !== null
          : item.workspaceId !== scope)
      )
        continue;
      if (item.state !== "ended")
        scopedStart = Math.min(scopedStart ?? item.startedAt, item.startedAt);
      const row = rows.get(item.id) ?? fresh(item.id, item.name);
      row.name = item.name;
      row.partial ||=
        item.since !== null ||
        item.partial ||
        (scope !== null && (item.moved || item.continued));
      switch (item.state) {
        case "working":
          row.workingMs += duration(item, now);
          break;
        case "blocked": {
          const observed = duration(item, now);
          row.blockedMs += observed;
          if (!item.continued) row.blockedOccurrences++;
          if (scope !== null || !item.moved) {
            const samples = waits.get(item.id) ?? [];
            samples.push(observed + (scope === null ? item.priorMs : 0));
            waits.set(item.id, samples);
          }
          break;
        }
        case "done":
          if (!item.continued) row.plated++;
          break;
        case "ended":
          row.ended++;
          break;
        case "idle":
          break;
        default:
          item.state satisfies never;
      }
      rows.set(item.id, row);
    }
    const values = [...rows.values()];
    const combine = (row: RecapRow, samples: number[]) => {
      samples.sort((a, b) => a - b);
      if (samples.length) {
        const middle = Math.floor(samples.length / 2);
        row.medianWaitMs =
          samples.length % 2
            ? samples[middle]!
            : (samples[middle - 1]! + samples[middle]!) / 2;
      }
      row.worstWaitMs = samples.at(-1) ?? null;
    };
    for (const row of values) {
      row.partial ||= this.truncated;
      all.workingMs += row.workingMs;
      all.blockedMs += row.blockedMs;
      all.blockedOccurrences += row.blockedOccurrences;
      all.plated += row.plated;
      all.ended += row.ended;
      all.partial ||= row.partial;
      combine(row, waits.get(row.id) ?? []);
    }
    combine(all, [...waits.values()].flat());
    return {
      ...all,
      partial: all.partial || interrupted || this.truncated,
      interrupted,
      truncated: this.truncated,
      startedAt: scopedStart,
      agents: values,
      workspaces: [...workspaces].map(([id, label]) => ({ id, label })),
    };
  }
}
