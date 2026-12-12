import { describe, expect, it, vi } from "vitest";
import type {
  AgentRecord,
  AgentStateEvent,
} from "../../protocol/generated/agent-state-event";
import fixtureSnapshot from "../../protocol/fixtures/snapshot.v1.json";
import {
  blockedPlacements,
  compactIdentity,
  compactPixelText,
  donePlateGeometry,
  doorGeometry,
  stationName,
  stationStatus,
  stationTicketGeometry,
  workspaceDisplayName,
} from "./scene/geometry";
import { BUSSER_SWEEP_MS, busserSweepSample } from "./scene/lifecycle";
import { BOARD_HEADERS, boardPaintStrings } from "./scene/kitchen-scene";
import {
  columnCount,
  computeFreezerLayout,
  computeLayout,
  reconcileStationSlots,
  stationSlotCapacity,
  stationNameSize,
} from "./scene/layout";
import { ParticlePool } from "./scene/particles";
import { TransitionEngine } from "./scene/transition";
import { SharedBellAudio } from "./sound/bell";
import {
  AgentStore,
  BOARD_LIMIT,
  type Scheduler,
  type StoreChange,
} from "./state/store";
import { AgentWebSocketClient, type SocketLike } from "./state/ws-client";
import { resolveTheme } from "./theme/theme";
import { tokens } from "./theme/tokens";

function luminance(hex: string) {
  const channel = (offset: number) => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}
function contrastRatio(one: string, two: string) {
  const a = luminance(one),
    b = luminance(two);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

class FakeClock implements Scheduler {
  time = 0;
  private next = 1;
  private jobs = new Map<number, { at: number; fn: () => void }>();
  private callbacks = new Map<number, () => void>();
  now = () => this.time;
  setTimeout(fn: () => void, ms: number) {
    const id = this.next++;
    this.jobs.set(id, { at: this.time + ms, fn });
    this.callbacks.set(id, fn);
    return id;
  }
  clearTimeout(id: unknown) {
    this.jobs.delete(id as number);
  }
  advance(ms: number) {
    this.time += ms;
    for (;;) {
      const job = [...this.jobs]
        .sort((a, b) => a[1].at - b[1].at)
        .find(([, value]) => value.at <= this.time);
      if (!job) return;
      this.jobs.delete(job[0]);
      job[1].fn();
    }
  }
  nextDeadline() {
    return Math.min(...[...this.jobs.values()].map((job) => job.at));
  }
  latestTimerId() {
    return this.next - 1;
  }
  invoke(id: number) {
    this.callbacks.get(id)?.();
  }
}
const agent = (
  state: AgentRecord["state"] = "working",
  id = "a",
  progress: number | null = 0.4,
): AgentRecord => ({
  id,
  name: `agent-${id}`,
  state,
  progress,
  stateEnteredAt: "2026-07-31T00:00:00Z",
  accentIndex: id.charCodeAt(0) % 12,
  model: "codex",
  workspace: "/work",
  session: { runtimeMs: 1_000, tickets: 2 },
});
const snapshot = (
  ...agents: AgentRecord[]
): Extract<AgentStateEvent, { type: "snapshot" }> => ({
  version: 1,
  type: "snapshot",
  mode: "live",
  sourceStatus: "connected",
  agents,
});
const upsert = (record: AgentRecord): AgentStateEvent => ({
  version: 1,
  type: "delta",
  mode: "live",
  operation: "upsert",
  agent: record,
});

describe("agent store machines", () => {
  it("keeps workspace scope local while global blocked events and counts remain visible", () => {
    const store = new AgentStore(),
      here = { ...agent("working", "a"), workspaceId: "ws-1" },
      elsewhere = { ...agent("blocked", "b"), workspaceId: "ws-2" },
      events: string[] = [];
    store.onEvent((event) => {
      if (event.type === "state") events.push(`${event.agentId}:${event.to}`);
    });
    store.apply({
      ...snapshot(here, elsewhere),
      workspaces: [
        { id: "ws-1", label: "same" },
        { id: "ws-2", label: "same" },
        { id: "ws-empty", label: "empty" },
      ],
    });
    store.selectWorkspace("ws-1");
    expect([...store.snapshot().agents.keys()]).toEqual(["a", "b"]);
    expect([...store.snapshot().visibleAgents.keys()]).toEqual(["a"]);
    expect(store.snapshot().blockedElsewhere).toBe(1);
    expect(events).toContain("b:blocked");

    store.select("a");
    store.selectWorkspace("ws-2");
    expect(store.snapshot().selectedId).toBeNull();
    expect([...store.snapshot().visibleAgents.keys()]).toEqual(["b"]);
  });

  it("counts and reveals cleared cooks only in the chosen workspace", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock, { doneTimeoutMs: 50 });
    store.apply({
      ...snapshot(
        { ...agent("done", "a"), workspaceId: "one" },
        { ...agent("done", "b"), workspaceId: "two" },
        { ...agent("blocked", "c"), stateKnown: false, workspaceId: "two" },
      ),
      workspaces: [
        { id: "one", label: "One" },
        { id: "two", label: "Two" },
      ],
    });
    store.selectWorkspace("one");
    clock.advance(50);
    expect(store.snapshot()).toMatchObject({
      count: 1,
      visibleAgents: { size: 0 },
      hiddenDone: 1,
      blockedElsewhere: 0,
    });
    store.revealCleared();
    store.selectWorkspace(null);
    expect([...store.snapshot().visibleAgents.keys()]).toEqual(["a", "c"]);
    expect(store.snapshot()).toMatchObject({
      count: 3,
      visibleAgents: { size: 2 },
      hiddenDone: 1,
      unknown: 1,
      blocked: [],
    });
    store.destroy();
  });
  it("retains workspace scope by id across rename and removal without label reassignment", () => {
    const store = new AgentStore(),
      scoped = { ...agent("working", "a"), workspaceId: "ws-1" };
    store.apply({
      ...snapshot(scoped),
      workspaces: [{ id: "ws-1", label: "old" }],
    });
    store.selectWorkspace("ws-1");
    store.apply({
      ...snapshot({ ...scoped, workspace: "renamed" }),
      workspaces: [{ id: "ws-1", label: "renamed" }],
    });
    expect(store.snapshot().scope?.label).toBe("renamed");
    store.apply({
      ...snapshot(),
      workspaces: [{ id: "ws-2", label: "renamed" }],
    });
    expect(store.snapshot()).toMatchObject({
      scope: { id: "ws-1", label: "renamed", unavailable: true },
      visibleAgents: { size: 0 },
    });
    // A menu selection may arrive after the workspace list changed.
    store.selectWorkspace("ws-3");
    expect(store.snapshot().scope?.label).toBe("ws-3");
    store.apply({
      ...snapshot(),
      workspaces: [{ id: "ws-3", label: "online" }],
    });
    expect(store.snapshot().scope).toEqual({ id: "ws-3", label: "online" });
  });
  it("keeps selection and history when stable identity moves pane and workspace", () => {
    const store = new AgentStore();
    const before = { ...agent(), paneId: "pane-a", workspace: "Kitchen" };
    store.apply(snapshot(before));
    store.select(before.id);
    const history = store.snapshot().agents.get(before.id)!.history;
    store.apply(
      upsert({
        ...before,
        paneId: "pane-b",
        workspace: "Pantry",
        session: { ...before.session, runtimeMs: 2_000 },
      }),
    );
    const moved = store.snapshot();
    expect(moved.selectedId).toBe(before.id);
    expect(moved.agents.get(before.id)?.workspace).toBe("Pantry");
    expect(moved.agents.get(before.id)?.history).toBe(history);
    expect(moved.board).toHaveLength(0);
  });
  it("keeps fixture feed identity and layout unchanged when atmosphere is off", () => {
    const store = new AgentStore();
    store.apply(fixtureSnapshot as AgentStateEvent);
    const projection = () => {
      const agents = [...store.snapshot().agents.values()],
        layout = computeLayout(
          1200,
          740,
          agents.map(({ id }) => id),
        );
      return {
        feed: agents.map(({ id, name, workspace, state }) => ({
          id,
          name,
          workspace,
          state,
        })),
        labels: agents.map((agent) => ({
          name: stationName(agent),
          status: stationStatus(agent),
        })),
        stations: layout.stations,
      };
    };
    const atmosphereOn = projection();
    store.setSettings({ atmosphere: false });

    expect(projection()).toEqual(atmosphereOn);
  });
  it("paints fixture-backed 86 board columns with truthful runtime", () => {
    const store = new AgentStore();
    store.apply(fixtureSnapshot as AgentStateEvent);
    const ended = { ...fixtureSnapshot.agents[0]!, state: "ended" as const };
    store.apply(upsert(ended));

    expect(BOARD_HEADERS).toEqual(["COOK", "MISE TIME"]);
    expect(boardPaintStrings(store.snapshot().board[0]!)).toEqual([
      "REFACTOR-AGENT",
      "15:01",
    ]);
    expect(boardPaintStrings(store.snapshot().board[0]!)[1]).not.toContain(
      "15M",
    );
    expect(
      boardPaintStrings({
        name: "zero",
        session: { runtimeMs: 0, tickets: 0 },
      }),
    ).toEqual(["ZERO", "—"]);
  });
  it("keeps only the current feed state while rapid changes interrupt the animation", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock),
      engine = new TransitionEngine();
    store.onEvent((event) => {
      if (event.type === "state" && event.from)
        engine.begin(event.agentId, event.from, event.to, clock.now());
    });
    store.apply(snapshot(agent("working")));
    clock.advance(100);
    store.apply(upsert(agent("blocked")));
    expect(store.snapshot().agents.get("a")?.state).toBe("blocked");
    clock.advance(200);
    store.apply(upsert(agent("working")));
    expect(engine.sample("a", clock.now())).toMatchObject({
      from: "blocked",
      to: "working",
    });
    clock.advance(800);
    expect(engine.sample("a", clock.now())?.progress).toBe(1);
    expect(engine.sample("a", clock.now())).toBeNull();
    expect(store.snapshot().agents.get("a")?.state).toBe("working");
  });
  it("retains authoritative done agents while clearing and revealing presentation", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock, { doneTimeoutMs: 50 }),
      events: string[] = [];
    store.onEvent((event) => events.push(event.type));
    store.apply(snapshot(agent("done")));
    clock.advance(49);
    expect(store.snapshot().agents.size).toBe(1);
    clock.advance(1);
    expect(store.snapshot()).toMatchObject({
      count: 1,
      visibleAgents: { size: 0 },
      hiddenDone: 1,
      mode: "live",
    });
    expect(store.snapshot().agents.get("a")?.state).toBe("done");
    expect(events.at(-1)).toBe("cleared");
    store.apply(snapshot(agent("done")));
    expect(store.snapshot().visibleAgents.size).toBe(0);
    store.revealCleared();
    expect(store.snapshot()).toMatchObject({
      visibleAgents: { size: 1 },
      hiddenDone: 0,
    });
    expect(events.at(-1)).toBe("reveal");
    store.setSettings({ doneTimeoutMs: 100 });
    clock.advance(50);
    expect(store.snapshot().visibleAgents.size).toBe(1);
    clock.advance(50);
    expect(store.snapshot().visibleAgents.size).toBe(1);
  });
  it("scopes blocked and done totals to visible agents", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock, { doneTimeoutMs: 50 });
    store.apply(snapshot(agent("done"), agent("blocked", "b")));
    clock.advance(50);
    expect(store.snapshot()).toMatchObject({
      blocked: [{ id: "b" }],
      hiddenDone: 1,
      plated: 1,
      visibleAgents: { size: 1 },
    });
  });
  it("does not extend a done deadline for progress deltas", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock, { doneTimeoutMs: 50 }),
      events: string[] = [];
    store.onEvent((event) => events.push(event.type));
    store.apply(snapshot(agent("done")));
    expect(clock.nextDeadline()).toBe(50);
    clock.advance(40);
    store.apply(upsert(agent("done", "a", 0.9)));
    expect(clock.nextDeadline()).toBe(50);
    clock.advance(10);
    expect(store.snapshot()).toMatchObject({
      count: 1,
      visibleAgents: { size: 0 },
    });
    expect(events.filter((event) => event === "cleared")).toHaveLength(1);
  });
  it("clears stale dismissal only for resumption, removal, end, or a new period", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock, { doneTimeoutMs: 50 }),
      done = agent("done");
    store.apply(snapshot(done));
    clock.advance(50);
    store.apply(upsert({ ...done, state: "working" }));
    expect(store.snapshot()).toMatchObject({
      visibleAgents: { size: 1 },
      hiddenDone: 0,
    });
    store.apply(upsert({ ...done, stateEnteredAt: "2026-07-31T00:01:00Z" }));
    expect(store.snapshot().visibleAgents.size).toBe(1);
    clock.advance(50);
    expect(store.snapshot().visibleAgents.size).toBe(0);
    store.apply({
      version: 1,
      type: "delta",
      mode: "live",
      operation: "remove",
      agentId: done.id,
    });
    expect(store.snapshot()).toMatchObject({ count: 0, hiddenDone: 0 });
    store.apply(upsert({ ...done, state: "ended" }));
    expect(store.snapshot()).toMatchObject({ count: 0, hiddenDone: 0 });
    const fresh = new AgentStore(clock, { doneTimeoutMs: 50 });
    fresh.apply(snapshot(done));
    expect(fresh.snapshot()).toMatchObject({
      count: 1,
      visibleAgents: { size: 1 },
    });
  });
  it.each([300_000, 600_000, 1_200_000])(
    "applies the %i ms timeout to an existing done cook",
    (doneTimeoutMs) => {
      const clock = new FakeClock(),
        initialTimeout = doneTimeoutMs === 1_200_000 ? 300_000 : 1_200_000,
        store = new AgentStore(clock, { doneTimeoutMs: initialTimeout }),
        events: string[] = [];
      store.onEvent((event) => events.push(event.type));
      store.apply(snapshot(agent("done")));
      clock.advance(120_000);
      store.setSettings({ doneTimeoutMs });

      expect(clock.nextDeadline()).toBe(doneTimeoutMs);
      clock.advance(doneTimeoutMs - 120_000 - 1);
      expect(store.snapshot().visibleAgents.size).toBe(1);
      clock.advance(1);
      expect(store.snapshot()).toMatchObject({
        count: 1,
        visibleAgents: { size: 0 },
      });
      expect(events.at(-1)).toBe("cleared");
    },
  );
  it("expires an existing done cook immediately when the shortened deadline elapsed", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock, { doneTimeoutMs: 1_200_000 }),
      events: string[] = [];
    store.onEvent((event) => events.push(event.type));
    store.apply(snapshot(agent("done")));
    clock.advance(600_000);
    store.setSettings({ doneTimeoutMs: 300_000 });
    expect(store.snapshot().agents.get("a")?.clearing).toEqual({ since: 0 });
    expect(clock.nextDeadline()).toBe(clock.now());
    clock.advance(0);
    expect(events.filter((event) => event === "cleared")).toHaveLength(1);
  });
  it("keeps stale deadline callbacks inert after lengthening a done timeout", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock, { doneTimeoutMs: 300_000 }),
      events: string[] = [];
    store.onEvent((event) => events.push(event.type));
    store.apply(snapshot(agent("done")));
    const staleTimer = clock.latestTimerId();
    clock.advance(60_000);
    store.setSettings({ doneTimeoutMs: 1_200_000 });
    expect(clock.nextDeadline()).toBe(1_200_000);
    clock.invoke(staleTimer);
    expect(store.snapshot().visibleAgents.size).toBe(1);
    clock.advance(1_140_000);
    expect(events.at(-1)).toBe("cleared");
  });
  it("gives a newer done generation a fresh deadline and rejects its stale callback", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock, { doneTimeoutMs: 50 }),
      events: string[] = [];
    store.onEvent((event) => events.push(event.type));
    store.apply(snapshot(agent("done")));
    const staleTimer = clock.latestTimerId();
    events.length = 0;
    clock.advance(40);
    store.apply(
      upsert({
        ...agent("done", "a", 0.9),
        stateEnteredAt: "2026-07-31T00:00:00.500Z",
      }),
    );
    expect(store.snapshot().agents.get("a")).toMatchObject({
      stateEnteredAt: "2026-07-31T00:00:00.500Z",
      clearing: { since: 40 },
    });
    expect(clock.nextDeadline()).toBe(90);
    expect(store.snapshot().agents.get("a")?.history).toHaveLength(2);
    expect(events.filter((event) => event === "state")).toHaveLength(0);
    clock.invoke(staleTimer);
    clock.advance(10);
    expect(store.snapshot().visibleAgents.size).toBe(1);
    clock.advance(40);
    expect(events.filter((event) => event === "cleared")).toHaveLength(1);
  });
  it("cancels done work and arms a fresh generation after working", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock, { doneTimeoutMs: 50 });
    store.apply(snapshot(agent("done")));
    const firstTimer = clock.latestTimerId();
    clock.advance(40);
    store.apply(upsert(agent("working")));
    clock.invoke(firstTimer);
    expect(store.snapshot().agents.get("a")?.state).toBe("working");
    store.apply(
      upsert({
        ...agent("done"),
        stateEnteredAt: "2026-07-31T00:01:00Z",
      }),
    );
    expect(clock.nextDeadline()).toBe(90);
    clock.advance(50);
    expect(store.snapshot()).toMatchObject({
      count: 1,
      visibleAgents: { size: 0 },
    });
  });
  it("does not re-arm done cooks when the timeout value is unchanged", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock, { doneTimeoutMs: 600_000 });
    store.apply(snapshot(agent("done")));
    const timer = clock.latestTimerId();
    store.setSettings({ doneTimeoutMs: 600_000, sound: true });
    expect(clock.latestTimerId()).toBe(timer);
  });
  it("keeps the roster stable for metric samples and refreshes it for a new identity, state or period", () => {
    const store = new AgentStore();
    const first = agent();
    store.apply(snapshot(first));
    let summary = store.snapshot();
    for (const update of [
      { ...first },
      { ...first, progress: 0.9 },
      { ...first, session: { ...first.session, runtimeMs: 999 } },
    ]) {
      store.apply(upsert(update));
      expect(store.snapshot()).toBe(summary);
      expect(store.snapshot().agents.get("a")?.progress).toBe(update.progress);
    }
    const moved = { ...first, paneId: "moved" };
    for (const update of [
      moved,
      { ...moved, stateEnteredAt: "2026-08-03T00:00:01Z" },
      { ...moved, state: "blocked" as const },
    ]) {
      store.apply(upsert(update));
      expect(store.snapshot()).not.toBe(summary);
      summary = store.snapshot();
    }
  });
  it("updates one scoped cook without redrawing the room for session counters", () => {
    const store = new AgentStore(),
      cook = { ...agent("blocked"), workspaceId: "here" },
      samples: StoreChange[] = [];
    store.apply({
      ...snapshot(cook, { ...agent("working", "b"), workspaceId: "there" }),
      workspaces: [{ id: "here", label: "Here" }],
    });
    store.selectWorkspace("here");
    store.subscribe((change) => samples.push(change));
    const counts = { ...cook, session: { runtimeMs: 52000, tickets: 23 } };
    store.apply(upsert(counts));
    const live = store.snapshot();
    store.apply({
      ...snapshot(
        { ...counts, session: { ...counts.session, runtimeMs: 53000 } },
        { ...agent("working", "b"), workspaceId: "there" },
      ),
      workspaces: [{ id: "here", label: "Here" }],
    });
    expect(store.snapshot()).toBe(live);
    expect(live.blocked[0]?.session.runtimeMs).toBe(53000);
    const progress = { ...counts, progress: 0.68 };
    store.apply(upsert(progress));
    const { agents, visibleAgents, blocked } = store.snapshot();
    expect(blocked[0]).toMatchObject(progress);
    expect(agents.get("a")).toBe(blocked[0]);
    expect(visibleAgents.get("a")).toBe(blocked[0]);
    expect(visibleAgents.has("b")).toBe(false);
    store.apply(upsert({ ...progress, accentIndex: 8 }));
    store.apply(upsert({ ...progress, state: "working" }));
    expect(samples).toEqual([
      { type: "session" },
      { type: "session" },
      { type: "station", agentId: "a" },
      { type: "station", agentId: "a" },
      { type: "kitchen" },
    ]);
    expect(store.snapshot()).toMatchObject({ working: 1, blocked: [] });
  });
  it("projects observed states and keeps dismissed done records in the source total", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock, { doneTimeoutMs: 50 }),
      unknown = { ...agent("blocked", "unknown"), stateKnown: false };
    store.apply(
      snapshot(
        agent("working", "working"),
        agent("blocked", "blocked"),
        agent("done", "done"),
        unknown,
      ),
    );
    expect(store.snapshot()).toMatchObject({
      count: 4,
      visibleAgents: { size: 4 },
      hiddenDone: 0,
      working: 1,
      blocked: [{ id: "blocked" }],
      plated: 1,
      unknown: 1,
    });
    clock.advance(50);
    expect(store.snapshot()).toMatchObject({
      count: 4,
      visibleAgents: { size: 3 },
      hiddenDone: 1,
      plated: 1,
    });
    expect(store.snapshot().mode).toBe("live");
    store.apply(snapshot());
    expect(store.snapshot()).toMatchObject({
      count: 0,
      visibleAgents: { size: 0 },
      hiddenDone: 0,
    });
    expect(store.snapshot().mode).toBe("empty");
  });
  it("records only strictly newer same-state observation periods", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock),
      first = agent("working"),
      reentered = { ...first, stateEnteredAt: "2026-07-31T00:00:00.500Z" },
      events: string[] = [];
    store.onEvent((event) => events.push(event.type));
    store.apply(snapshot(first));
    events.length = 0;
    clock.advance(100);
    store.setDisconnected();
    clock.advance(100);
    store.apply(snapshot(reentered));
    store.apply(upsert(reentered));
    store.apply(
      upsert({ ...first, stateEnteredAt: "2026-07-30T23:59:59.999Z" }),
    );
    expect(store.snapshot().agents.get("a")?.stateEnteredAt).toBe(
      "2026-07-30T23:59:59.999Z",
    );
    expect(store.snapshot().agents.get("a")?.history).toEqual([
      { state: "working", startedAt: 0 },
      { state: "gap", startedAt: 100 },
      { state: "working", startedAt: 200 },
    ]);
    expect(events.filter((event) => event === "state")).toHaveLength(0);
  });
  it("atomically replaces demo agents and source status from a live snapshot", () => {
    const store = new AgentStore();
    store.apply({
      version: 1,
      type: "snapshot",
      mode: "demo",
      sourceStatus: "unavailableSocket",
      agents: [agent("blocked", "demo-cook")],
    });
    store.apply(snapshot(agent("working", "live-agent")));
    expect(store.snapshot()).toMatchObject({
      mode: "live",
      feedMode: "live",
      sourceStatus: "connected",
    });
    expect([...store.snapshot().agents.keys()]).toEqual(["live-agent"]);
  });
  it("keeps demo mode for an empty unsupported snapshot", () => {
    const store = new AgentStore();
    store.apply({
      version: 1,
      type: "snapshot",
      mode: "demo",
      sourceStatus: "unsupportedProtocol",
      sourceDiagnostic: {
        observedProtocol: 23,
        supportedProtocols: [19, 20],
        nextAction: "upgrade Herdr, then retry",
      },
      agents: [],
    });
    expect(store.snapshot()).toMatchObject({
      mode: "demo",
      sourceStatus: "unsupportedProtocol",
    });
    store.apply(snapshot());
    expect(store.snapshot().mode).toBe("empty");
  });
  it("keeps the latest 50 visits when a whole roster leaves at once", () => {
    const store = new AgentStore();
    const cooks = Array.from({ length: BOARD_LIMIT + 5 }, (_, i) =>
      agent("blocked", String.fromCharCode(65 + i)),
    );
    store.apply(snapshot(...cooks));
    store.apply(snapshot(...cooks.map(({ id }) => agent("ended", id))));
    expect(store.snapshot().agents.size).toBe(0);
    expect(store.snapshot().board).toHaveLength(BOARD_LIMIT);
    expect(store.snapshot().board[0]).toMatchObject({
      sourceId: "F",
      finalState: "blocked",
    });
    expect(store.recapSummary(undefined).ended).toBe(cooks.length);
  });
  it.each(["blocked", "working", "done"] as const)(
    "records a truthful %s final state",
    (finalState) => {
      const clock = new FakeClock(),
        store = new AgentStore(clock);
      store.apply(snapshot(agent(finalState)));
      clock.advance(10);
      store.apply(upsert(agent("ended")));
      expect(store.snapshot().board).toHaveLength(1);
      expect(store.snapshot().board[0]?.finalState).toBe(finalState);
    },
  );
  it("deduplicates repeated ended snapshots without replacing the truthful final state or FIFO position", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock);
    store.apply(snapshot(agent("blocked", "a"), agent("working", "b")));
    store.apply(upsert(agent("ended", "a")));
    const endedAt = store.snapshot().board[0]!.endedAt;
    clock.advance(1_000);
    store.apply(snapshot(agent("working", "b"), agent("ended", "a")));
    expect(store.snapshot().board).toHaveLength(1);
    expect(store.snapshot().board[0]).toMatchObject({
      sourceId: "a",
      finalState: "blocked",
      endedAt,
    });
  });
  it("keeps a live terminal and its earlier session independently selectable", () => {
    const store = new AgentStore();
    store.apply(snapshot(agent("working", "1")));
    store.apply(upsert(agent("ended", "1")));
    const lifetime = store.snapshot().board[0]!.id;
    store.select(lifetime);
    store.apply(upsert(agent("blocked", "1")));
    expect(lifetime).not.toBe("1");
    expect(store.snapshot().visibleAgents.get("1")?.state).toBe("blocked");
    expect(store.snapshot().selectedId).toBe(lifetime);
    store.select("1");
    store.apply(upsert(agent("ended", "1")));
    expect(store.snapshot().selectedId).toBeNull();
    expect(store.snapshot().board[0]!.id).toBe(lifetime);
  });
  it("keeps each death of a reused pane on the 86 board", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock);
    clock.time = 1_700_000_000_000;
    store.apply(snapshot(agent("working", "p-1")));
    store.apply(upsert(agent("ended", "p-1")));
    clock.advance(1_000);
    store.apply(upsert(agent("idle", "p-1")));
    store.apply(upsert(agent("ended", "p-1")));
    const board = store.snapshot().board;
    expect(board).toHaveLength(2);
    expect(board.map((entry) => entry.sourceId)).toEqual(["p-1", "p-1"]);
    expect(board[1]!.id).toBeGreaterThan(board[0]!.id);
    expect(board.map((entry) => entry.finalState)).toEqual(["working", "idle"]);
  });
  it("updates the latest reused lifetime in place on a duplicate ended replay", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock);
    store.apply(snapshot(agent("working", "p-1")));
    store.apply(upsert(agent("ended", "p-1")));
    store.apply(upsert(agent("blocked", "p-1")));
    store.apply(upsert(agent("ended", "p-1")));
    const before = store.snapshot().board;
    clock.advance(5_000);
    store.apply(
      snapshot({
        ...agent("ended", "p-1"),
        name: "replayed",
        session: { runtimeMs: 9_000, tickets: 8 },
      }),
    );
    const board = store.snapshot().board;
    expect(board.map((entry) => entry.id)).toEqual(
      before.map((entry) => entry.id),
    );
    expect(board[0]).toEqual(before[0]);
    expect(board[1]).toMatchObject({
      sourceId: "p-1",
      name: "replayed",
      session: { runtimeMs: 9_000, tickets: 8 },
      finalState: "blocked",
      endedAt: before[1]?.endedAt,
    });
  });
  it("keeps lifetime ids monotonic after the board cap and clears an evicted selection", () => {
    const store = new AgentStore();
    for (let i = 0; i < BOARD_LIMIT; i++) {
      store.apply(upsert(agent("working", "p-1")));
      store.apply(upsert(agent("ended", "p-1")));
    }
    const before = store.snapshot().board.map((entry) => entry.id);
    store.select(before[0]!);
    store.apply(upsert(agent("working", "p-1")));
    store.apply(upsert(agent("ended", "p-1")));
    expect(store.snapshot().selectedId).toBeNull();
    const ids = store.snapshot().board.map((entry) => entry.id);
    expect(ids).toHaveLength(BOARD_LIMIT);
    expect(ids.slice(0, -1)).toEqual(before.slice(1));
    expect(ids.at(-1)!).toBeGreaterThan(before.at(-1)!);
  });
  it("keeps projection ids unique when a source id resembles a lifetime id", () => {
    const store = new AgentStore();
    store.apply(snapshot(agent("working", "a")));
    store.apply(upsert(agent("ended", "a")));
    store.apply(upsert(agent("working", "a")));
    store.apply(upsert(agent("ended", "a")));
    store.apply(upsert(agent("ended", "a:1")));
    const board = store.snapshot().board;
    expect(new Set(board.map((entry) => entry.id)).size).toBe(3);
    expect(board.at(-1)).toMatchObject({ sourceId: "a:1" });
  });
});

describe("layout, transitions and resources", () => {
  it("retains canonical station slots through roster churn", () => {
    const rects = (slots: readonly (string | null)[]) =>
        Object.fromEntries(
          computeLayout(1200, 740, slots).stations.map(({ id, ...rect }) => [
            id,
            rect,
          ]),
        ),
      reconcile = (
        previous: readonly (string | null)[],
        ids: readonly string[],
      ) => reconcileStationSlots(previous, ids),
      ids = (count: number) =>
        Array.from({ length: count }, (_, index) => `agent-${index + 1}`);

    expect(
      [0, 1, 2, 3, 5, 6, 7, 9, 12, 13, 19].map(stationSlotCapacity),
    ).toEqual([0, 1, 2, 6, 6, 6, 12, 12, 12, 18, 24]);

    let slots = reconcile([], ids(4));
    const four = rects(slots);
    slots = reconcile(slots, ids(5));
    for (const id of ["agent-1", "agent-2", "agent-3", "agent-4"])
      expect(rects(slots)[id]).toEqual(four[id]);
    slots = reconcile(slots, ["agent-1", "agent-3", "agent-4", "agent-5"]);
    expect(slots).toEqual([
      "agent-1",
      null,
      "agent-3",
      "agent-4",
      "agent-5",
      null,
    ]);
    for (const id of ["agent-1", "agent-3", "agent-4"])
      expect(rects(slots)[id]).toEqual(four[id]);
    slots = reconcile(slots, [
      "agent-1",
      "agent-3",
      "agent-4",
      "agent-5",
      "new",
    ]);
    expect(slots[1]).toBe("new");

    slots = reconcile(slots, ids(8));
    const eight = rects(slots);
    slots = reconcile(slots, [...ids(8), "agent-9"]);
    expect(rects(slots)).toMatchObject(eight);
    slots = reconcile(slots, [
      "agent-1",
      "agent-4",
      "agent-5",
      "agent-7",
      "agent-9",
      "x",
      "y",
    ]);
    slots = reconcile(slots, [
      "agent-4",
      "agent-5",
      "agent-7",
      "agent-9",
      "y",
      "z",
      "z",
    ]);
    expect(slots).toHaveLength(12);
    expect(slots.filter((id) => id !== null)).toEqual([
      "z",
      "agent-4",
      "agent-5",
      "y",
      "agent-7",
      "agent-9",
    ]);
    expect(new Set(slots.filter((id) => id !== null)).size).toBe(6);

    const six = reconcile([], ids(6)),
      sixRects = rects(six),
      sevenRects = rects(reconcile(six, ids(7)));
    expect(sevenRects["agent-1"]).not.toEqual(sixRects["agent-1"]);

    for (const [width, height] of [
      [320, 640],
      [390, 844],
      [1280, 720],
    ] as const)
      for (const station of computeLayout(width, height, [
        "a",
        null,
        "b",
        null,
        "c",
        null,
      ]).stations) {
        expect(station.x).toBeGreaterThanOrEqual(0);
        expect(station.y).toBeGreaterThanOrEqual(0);
        expect(station.x + station.width).toBeLessThanOrEqual(width);
        expect(station.y + station.height).toBeLessThanOrEqual(height);
      }
  });
  it("places only the newest fitting freezer spirits in deterministic safe slots", () => {
    const ids = Array.from({ length: 20 }, (_, index) => index + 1),
      first = computeFreezerLayout(420, 480, ids),
      second = computeFreezerLayout(420, 480, ids);
    expect(first).toEqual(second);
    expect(first.spirits.length).toBeGreaterThan(0);
    expect(first.spirits.map((slot) => slot.id)).toEqual(
      ids.slice(-first.spirits.length),
    );
    expect(first.totalSpirits).toBe(ids.length);
    expect(first.spirits[0]!.x).toBe(first.floor.x);
    expect(first.spirits[1]!.x + first.spirits[1]!.width).toBe(
      first.floor.x + first.floor.width,
    );
    expect(computeFreezerLayout(320, 640, ids).spirits.length).toBeGreaterThan(
      0,
    );
    for (const [index, slot] of first.spirits.entries()) {
      expect(slot.x).toBeGreaterThanOrEqual(first.floor.x);
      expect(slot.y).toBeGreaterThanOrEqual(first.floor.y);
      expect(slot.x + slot.width).toBeLessThanOrEqual(
        first.floor.x + first.floor.width,
      );
      expect(slot.y + slot.height).toBeLessThanOrEqual(
        first.floor.y + first.floor.height,
      );
      for (const keepout of [
        first.door,
        ...first.racks,
        ...first.frost,
        first.emptyPill,
      ])
        expect(
          slot.x < keepout.x + keepout.width &&
            keepout.x < slot.x + slot.width &&
            slot.y < keepout.y + keepout.height &&
            keepout.y < slot.y + slot.height,
        ).toBe(false);
      for (const other of first.spirits.slice(index + 1))
        expect(
          slot.x < other.x + other.width &&
            other.x < slot.x + slot.width &&
            slot.y < other.y + other.height &&
            other.y < slot.y + slot.height,
        ).toBe(false);
    }
  });
  it.each([
    [1, 1, 1, false],
    [6, 3, 2, false],
    [12, 6, 2, true],
  ] as const)("lays out %i agents", (count, columns, rows, banquet) => {
    const result = computeLayout(
      1200,
      740,
      Array.from({ length: count }, (_, i) => String(i)),
    );
    expect([result.columns, result.rows, result.banquet]).toEqual([
      columns,
      rows,
      banquet,
    ]);
    expect(result.stations).toHaveLength(count);
    for (const rect of result.stations) {
      expect(rect.width).toBeGreaterThan(0);
      expect(rect.x + rect.width).toBeLessThanOrEqual(1200);
    }
  });
  it.each([
    [320, 640],
    [390, 844],
    [720, 720],
    [1280, 720],
    [1440, 900],
  ])("keeps 1/6/12-agent layouts bounded at %ix%i", (width, height) => {
    for (const count of [1, 6, 12]) {
      const layout = computeLayout(
        width,
        height,
        Array.from({ length: count }, (_, index) => String(index)),
      );
      for (const station of layout.stations) {
        expect(station.x).toBeGreaterThanOrEqual(0);
        expect(station.y).toBeGreaterThanOrEqual(0);
        expect(station.x + station.width).toBeLessThanOrEqual(width);
        expect(station.y + station.height).toBeLessThanOrEqual(height);
      }
    }
  });
  it("pages dense kitchens without shrinking or losing stations", () => {
    for (const [width, height] of [
      [1280, 720],
      [320, 640],
      [342, 673],
      [320, 800],
      [320, 1440],
      [640, 360],
      [320, 320],
      [375, 380],
    ] as const)
      for (const count of [1, 2, 4, 8, 16, 30, 60]) {
        const ids = Array.from(
            { length: count },
            (_, index) => `cook-${index}`,
          ),
          first = computeLayout(width, height, ids),
          visible = new Set<string>();
        expect(first.totalCount).toBe(count);
        expect(first.pageCount).toBe(Math.ceil(count / first.capacity));
        for (let page = 0; page < first.pageCount; page++) {
          const layout = computeLayout(width, height, ids, page);
          expect(layout.pageIndex).toBe(page);
          for (const [i, station] of layout.stations.entries()) {
            visible.add(station.id);
            const above = layout.stations[i - layout.columns];
            if (above) expect(station.y).toBe(above.y + above.height);
            if (layout.banquet && station.column > 0) {
              const left = layout.stations[i - 1]!;
              expect(station.x).toBe(left.x + left.width);
            }
            expect(station.y).toBeGreaterThanOrEqual(
              layout.pass.y + layout.pass.height,
            );
            expect(station.width).toBeGreaterThanOrEqual(
              tokens.scene.layout.stationWidth * station.scale * layout.unit,
            );
            expect(station.height).toBeGreaterThanOrEqual(
              tokens.scene.layout.stationHeight * station.scale * layout.unit,
            );
            expect(station.x).toBeGreaterThanOrEqual(0);
            expect(station.y).toBeGreaterThanOrEqual(0);
            expect(station.x + station.width).toBeLessThanOrEqual(width);
            expect(station.y + station.height).toBeLessThanOrEqual(height);
            expect(station.y + station.height).toBeLessThanOrEqual(
              height - tokens.scene.layout.pagerReservedHeight + 0.001,
            );
          }
        }
        expect([...visible]).toEqual(ids);
        if (width === 1280 && count <= 8) {
          expect(first.pageCount).toBe(1);
          expect(first.columns).toBe(columnCount(count));
          expect(first.stations).toHaveLength(count);
        }
      }
  });
  it("gives the longest wait the first free place at the pass, regardless of station position", () => {
    const ids = Array.from({ length: 12 }, (_, index) => String(index)),
      layout = computeLayout(1280, 720, ids),
      waitOrder = [...ids].reverse(),
      placements = blockedPlacements(layout, waitOrder);
    expect(placements.get(waitOrder[0]!)?.queueOrdinal).toBe(1);
    expect(placements.get(waitOrder[0]!)?.kind).toBe("pass");
    expect([...placements.keys()]).toEqual(waitOrder);
  });
  it("keeps timers with their stations and the pass clear of first-row hats", () => {
    for (const [width, height] of [
      [320, 320],
      [390, 844],
      [640, 360],
      [1280, 633],
      [1280, 720],
      [1920, 1080],
    ] as const) {
      for (const count of [2, 6, 12, 30]) {
        const ids = Array.from({ length: count }, (_, i) => String(i)),
          layout = computeLayout(width, height, ids),
          first = layout.stations[0]!,
          placement = blockedPlacements(layout, [ids[1]!]).get(ids[1]!)!,
          hat =
            first.y +
            (19 +
              Math.min(
                ...tokens.scene.cook.standing.map((part) => part.geometry[1]),
              )) *
              layout.unit *
              first.scale;
        const { station, timer } = placement;
        expect(timer.y).toBeGreaterThanOrEqual(station.y);
        expect(timer.y + timer.height).toBeLessThanOrEqual(
          station.y + station.height,
        );
        expect(timer.x + timer.width / 2).toBeCloseTo(
          station.x + station.width / 2,
        );
        for (const box of [placement.ticket, placement.cookBounds])
          expect(box.y + box.height).toBeLessThan(hat);
      }
    }
  });
  it("keeps global blocked queue positions on later pages", () => {
    const ids = Array.from({ length: 30 }, (_, index) => `cook-${index}`),
      layout = computeLayout(1280, 720, ids, 1),
      placements = blockedPlacements(layout, ids);
    expect([...placements.values()].map((item) => item.queueOrdinal)).toEqual(
      layout.visibleIds.map((id) => ids.indexOf(id) + 1),
    );
    expect(
      [...placements.values()].every((item) => item.queueTotal === 30),
    ).toBe(true);
  });
  it("applies configured gutters and sparse composition dimensions", () => {
    const dense = computeLayout(
        390,
        844,
        Array.from({ length: 6 }, (_, index) => String(index)),
      ),
      sparse = computeLayout(1440, 900, ["solo"]),
      firstGap =
        dense.stations[1]!.x -
        (dense.stations[0]!.x + dense.stations[0]!.width);
    expect(firstGap).toBe(tokens.scene.layout.stationGutter * dense.unit);
    expect(firstGap).toBeGreaterThanOrEqual(6);
    expect(sparse.stations[0]!.scale).toBe(tokens.scene.layout.sparseScale);
    expect(sparse.stations[0]!.width).toBeGreaterThanOrEqual(350);
    expect(sparse.pass.width).toBeLessThanOrEqual(450);
    expect(sparse.pass.width).toBe(
      tokens.scene.layout.sparsePassWidth * sparse.unit,
    );
  });
  it.each([1, 2, 6, 12])(
    "keeps %i-agent compositions dense, bounded, and on-screen",
    (count) => {
      const layout = computeLayout(
        1200,
        740,
        Array.from({ length: count }, (_, i) => String(i)),
      );
      expect(layout.wall.height).toBeLessThanOrEqual(56 * layout.unit);
      expect(layout.pass.width).toBeLessThanOrEqual(132 * layout.unit);
      for (const station of layout.stations) {
        expect(station.width / layout.unit).toBeGreaterThanOrEqual(
          layout.banquet ? 28 : 40,
        );
        expect(station.y).toBeGreaterThan(layout.pass.y);
        expect(station.y + station.height).toBeLessThanOrEqual(740);
      }
    },
  );
  it.each([1, 2, 6, 12])(
    "gives %i agents useful pixel weight and balanced occupancy at 1280x633",
    (count) => {
      const layout = computeLayout(
        1280,
        633,
        Array.from({ length: count }, (_, i) => String(i)),
      );
      expect(layout.unit).toBe(4);
      for (const station of layout.stations) {
        const unit = layout.unit * station.scale;
        expect(
          tokens.scene.layout.blocked.cookHeight * unit,
        ).toBeGreaterThanOrEqual(67);
        const { topHeight, frontHeight } = tokens.scene.materials.station;
        expect((topHeight + frontHeight) * unit).toBeGreaterThanOrEqual(28);
        expect(stationNameSize(unit)).toBeGreaterThanOrEqual(10);
      }
      const bottom = Math.max(
        ...layout.stations.map((station) => station.y + station.height),
      );
      expect(bottom).toBeGreaterThanOrEqual(
        (633 - tokens.scene.layout.pagerReservedHeight) * 0.8,
      );
      expect(bottom).toBeLessThanOrEqual(633);
    },
  );
  it("caps and interrupts transitions at 800ms", () => {
    const engine = new TransitionEngine();
    expect(
      engine.begin("a", "working", "blocked", 0).durationMs,
    ).toBeLessThanOrEqual(800);
    engine.begin("a", "blocked", "working", 300);
    expect(engine.sample("a", 1100)?.progress).toBe(1);
    expect(engine.activeCount()).toBe(0);
  });
  it.each([
    [1440, 900, 1],
    [1440, 900, 6],
    [1440, 900, 12],
    [390, 844, 1],
    [390, 844, 6],
    [390, 844, 12],
    [320, 640, 1],
    [320, 640, 6],
    [320, 640, 12],
    [320, 345, 1],
    [600, 370, 2],
  ])(
    "allocates the maximal blocked prefix at %ix%i for %i cooks",
    (width, height, count) => {
      const ids = Array.from(
          { length: count },
          (_, index) => `agent-${String(index + 1).padStart(2, "0")}`,
        ),
        layout = computeLayout(width, height, ids),
        placements = blockedPlacements(layout, ids),
        ordered = layout.stations.map((station) => placements.get(station.id)!);
      expect(placements.size).toBe(layout.stations.length);
      expect(ordered.map((placement) => placement.queueOrdinal)).toEqual(
        layout.stations.map((_, index) => index + 1),
      );
      expect(ordered.map((placement) => placement.kind).join(",")).toMatch(
        /^pass(?:,pass)*(?:,station)*$/,
      );

      const pass = ordered.filter((placement) => placement.kind === "pass"),
        intersects = (
          a: (typeof ordered)[number]["cookBounds"],
          b: (typeof ordered)[number]["cookBounds"],
        ) =>
          a.x < b.x + b.width &&
          a.x + a.width > b.x &&
          a.y < b.y + b.height &&
          a.y + a.height > b.y;
      ordered.forEach((placement, index) => {
        for (const bound of [
          placement.cookBounds,
          placement.ticket,
          placement.timer,
        ]) {
          // Even a large solo cook needs to clear the controls at the top.
          expect(bound.y).toBeGreaterThanOrEqual(56);
          expect(intersects(bound, ordered[0]!.bell)).toBe(false);
          for (const other of ordered.slice(index + 1))
            for (const otherBound of [
              other.cookBounds,
              other.ticket,
              other.timer,
            ])
              expect(intersects(bound, otherBound)).toBe(false);
        }
      });
      for (const placement of ordered.filter(
        (item) => item.kind === "station",
      )) {
        for (const bound of [
          placement.cookBounds,
          placement.ticket,
          placement.timer,
        ]) {
          expect(bound.x).toBeGreaterThanOrEqual(placement.station.x - 0.001);
          expect(bound.y).toBeGreaterThanOrEqual(placement.station.y - 0.001);
          expect(bound.x + bound.width).toBeLessThanOrEqual(
            placement.station.x + placement.station.width + 0.001,
          );
          expect(bound.y + bound.height).toBeLessThanOrEqual(
            placement.station.y + placement.station.height + 0.001,
          );
        }
        const { ticket } = placement;
        const station = layout.stations.find(
          (item) => item.id === placement.id,
        )!;
        const home = stationTicketGeometry(layout.unit * station.scale);
        expect(ticket).toEqual({
          ...home,
          x: station.x + home.x,
          y: station.y + home.y,
        });
      }

      if (pass.length) {
        const retained = pass[0]!,
          next = blockedPlacements(layout, ids.slice(1), [retained]);
        for (const placement of next.values())
          if (placement.kind === "pass")
            for (const bound of [
              placement.cookBounds,
              placement.ticket,
              placement.timer,
            ])
              for (const occupied of [
                retained.cookBounds,
                retained.ticket,
                retained.timer,
              ])
                expect(intersects(bound, occupied)).toBe(false);
      }
    },
  );
  it.each([
    [1200, 740],
    [960, 540],
  ])(
    "grounds the %ix%i door frame and keeps its contents contained",
    (width, height) => {
      const layout = computeLayout(width, height, ["a", "b"]);
      for (const ajar of [false, true]) {
        const door = doorGeometry(layout, ajar);
        expect(door.frame.y + door.frame.height).toBe(layout.wall.height);
        expect(door.innerPanel.x).toBeGreaterThanOrEqual(door.frame.x);
        expect(door.innerPanel.y).toBeGreaterThan(door.frame.y);
        expect(door.innerPanel.x + door.innerPanel.width).toBeLessThanOrEqual(
          door.frame.x + door.frame.width,
        );
        expect(
          door.innerPanel.y + door.innerPanel.height + 2 * layout.unit,
        ).toBeLessThanOrEqual(door.frame.y + door.frame.height);
        expect(door.knob.x - door.knob.radius).toBeGreaterThanOrEqual(
          door.innerPanel.x,
        );
        expect(door.knob.x + door.knob.radius).toBeLessThanOrEqual(
          door.innerPanel.x + door.innerPanel.width,
        );
        expect(door.knob.y - door.knob.radius).toBeGreaterThanOrEqual(
          door.innerPanel.y,
        );
        expect(door.knob.y + door.knob.radius).toBeLessThanOrEqual(
          door.innerPanel.y + door.innerPanel.height,
        );
      }
    },
  );
  it.each([
    ["/work/customer-api", "customer-api"],
    ["/work/customer-api/", "customer-api"],
    ["C:\\work\\customer-api", "customer-api"],
    ["customer-api", "customer-api"],
    ["", "Unavailable"],
    ["/", "Unavailable"],
    ["C:\\", "Unavailable"],
  ])("derives workspace label %s as %s", (workspace, expected) => {
    expect(workspaceDisplayName(workspace)).toBe(expected);
  });
  it("updates the station when only its workspace changes", () => {
    const label = (workspace: string) =>
      stationName({ name: "Codex", workspace });
    expect(label("/work/customer-api")).toBe("CODEX · CUSTOMER-API");
    expect(label("/work/payments")).toBe("CODEX · PAYMENTS");
  });
  it("keeps workspace basenames visible when long station names match", () => {
    const labels = ["one", "two"].map((workspace) =>
      stationName({ name: "ABCDEFGHIJKLMNO", workspace: `/${workspace}` }, 10),
    );
    expect(labels).toEqual(["ABC... ONE", "ABC... TWO"]);
  });
  it("keeps joined emoji and accents intact in shortened names and pane IDs", () => {
    expect(compactIdentity("🧑‍🍳abcdef", 5)).toBe("🧑‍🍳a…ef");
    expect(compactIdentity("abcdef🧑‍🍳", 5)).toBe("ab…f🧑‍🍳");
    expect(compactPixelText("e\u0301clair", 5)).toBe("e\u0301c...");
    expect(
      stationName({ name: "🧑‍🍳", workspace: "kitchen" }, 11, "pane-32"),
    ).toBe("🧑‍🍳 · pane-32");
  });
  it("shows the pane alone when a name and separator would crowd it out", () => {
    const agent = { name: "Codex", workspace: "/app" };
    for (const width of [7, 8, 9, 10, 11])
      expect(stationName(agent, width, "pane-28")).toBe("pane-28");
    expect(stationName(agent, 15, "pane-28")).toBe("CODEX · pane-28");
    expect(compactIdentity("pane-28", 0)).toBe("");
  });
  it("retains the locator suffix when a station needs disambiguation", () => {
    const agent = { name: "料理人", workspace: "/one/台所" };
    expect(stationName(agent, 18)).toBe("料理人 · 台所");
    const label = stationName(agent, 18, "pane-🥘-二");
    expect(label).toContain("pane-🥘-二");
    expect(Array.from(label).length).toBeLessThanOrEqual(18);
    expect(stationName(agent, 30, "terminal-one")).toContain("terminal-one");
    const long = stationName(
      agent,
      18,
      "pane-with-a-very-long-shared-prefix-🥘-two",
    );
    expect(Array.from(long)).toHaveLength(18);
    expect(long).toMatch(/….*-two$/u);
  });
  it("keeps every banquet status within the 18-character bound", () => {
    const cases = [
      ["blocked", "AT THE PASS"],
      ["working", "FIRE"],
      ["done", "PLATED"],
      ["idle", "PREP"],
      ["ended", "86'D"],
    ] as const;
    for (const [state, status] of cases) {
      expect(stationStatus({ state })).toBe(status);
      expect(status.length).toBeLessThanOrEqual(18);
    }
    const placement = {
      kind: "station",
      queueOrdinal: 12,
      queueTotal: 12,
    } as const;
    expect(stationStatus({ state: "blocked" }, 0, placement)).toBe("BLOCKED");
    expect(
      stationStatus({ state: "blocked" }, 0, { ...placement, kind: "pass" }),
    ).toBe("AT THE PASS");
    expect(stationStatus({ state: "idle", stateKnown: false })).toBe(
      "UNKNOWN · PREP",
    );
    expect(
      stationStatus({ state: "working", answerReceivedUntil: 2000 }, 0),
    ).toBe("WORK RESUMED");
  });
  it("caps banquet identity labels so adjacent 12-agent cells retain separation", () => {
    const ids = Array.from({ length: 12 }, (_, i) => `visual-agent-${i + 1}`),
      layout = computeLayout(1280, 720, ids),
      labels = ids.map((_, i) =>
        stationName(
          {
            name: `Agent-${i + 1}`,
            workspace: `/service/very-long-workspace-${i + 1}`,
          },
          18,
        ),
      );
    expect(layout.banquet).toBe(true);
    expect(
      labels.every((name) => name.length <= 18 && name.includes("...")),
    ).toBe(true);
    const estimatedWidth =
      18 *
      stationNameSize(layout.unit * layout.stations[0]!.scale) *
      tokens.scene.layout.stationNameCharacterWidth;
    expect(estimatedWidth).toBeLessThan(layout.stations[0]!.width);
    expect(
      stationName({ name: "density-01", workspace: "/service/density" }, 6),
    ).toBe("D...01");
  });
  it("compacts arbitrary station text deterministically while preserving short demo labels", () => {
    expect(compactPixelText("CLAUDE · PAYMENTS")).toBe("CLAUDE · PAYMENTS");
    expect(
      compactPixelText(
        "AN-ARBITRARILY-LONG-LIVE-AGENT · AN-EVEN-LONGER-WORKSPACE",
      ),
    ).toBe("AN-ARBITRARILY-LONG-LIVE-AG...");
    expect(compactPixelText("  MODEL  ", 4)).toBe("M...");
    expect(compactPixelText("long", 2)).toBe("..");
  });
  it("places a finished plate on the counter with face-safe emphasis rays", () => {
    const plate = donePlateGeometry(48, 1, 19);
    expect(plate.center).toEqual({ x: 32, y: 18 });
    expect(plate.radius).toEqual({ x: 7, y: 2 });
    expect(plate.rays).toHaveLength(5);
    expect(plate.rays.every((ray) => ray.y >= 10)).toBe(true);
    expect(plate.rays.every((ray) => ray.y + ray.height <= 19)).toBe(true);
  });
  it("reuses and clears a fixed bounded particle pool", () => {
    const pool = new ParticlePool(2),
      first = pool.acquire(1, 2),
      other = pool.acquire(2, 3);
    expect(pool.acquire(3, 4)).toBeNull();
    expect(pool.activeCount).toBe(2);
    pool.update(1000);
    const second = pool.acquire(3, 4);
    expect(second).toBe(first);
    expect(other).not.toBeNull();
    expect(pool.particles).toHaveLength(2);
    expect(pool.reused).toBe(3);
    pool.releaseAll();
    expect(pool.activeCount).toBe(0);
  });
  it("sweeps deterministically across the affected station before expiring", () => {
    const rect = { x: 100, y: 200, width: 200, height: 100 },
      start = 1_000;
    expect(busserSweepSample(rect, start, start)).toEqual({
      progress: 0,
      x: 118,
      y: 243,
      alpha: 1,
    });
    expect(busserSweepSample(rect, start, start + BUSSER_SWEEP_MS / 2)).toEqual(
      { progress: 0.5, x: 200, y: 243, alpha: 1 },
    );
    expect(busserSweepSample(rect, start, start + BUSSER_SWEEP_MS)).toBeNull();
  });
});

describe("theme boundary and bell", () => {
  it("keeps every station name and state label at accessible contrast on the floor", () => {
    for (const themeIndex of [0, 1] as const) {
      const floor = tokens.scene.floor[themeIndex];
      expect(
        contrastRatio(tokens.scene.stationName[themeIndex], floor),
        `name:${themeIndex}`,
      ).toBeGreaterThanOrEqual(4.5);
      for (const state of [
        "idle",
        "working",
        "blocked",
        "done",
        "ended",
      ] as const)
        expect(
          contrastRatio(tokens.scene.stationState[state][themeIndex], floor),
          `${state}:${themeIndex}`,
        ).toBeGreaterThanOrEqual(4.5);
    }
    expect(tokens.scene.stationName[0]).toBe(tokens.scene.ink);
  });
  it("follows system lighting only for the system preference", () => {
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme("system", false)).toBe("light");
    expect(resolveTheme("dark", false)).toBe("dark");
    expect(resolveTheme("light", true)).toBe("light");
  });
  it("keeps the kitchen quiet when a browser refuses audio and retries on the next gesture", async () => {
    const resume = vi.fn().mockRejectedValueOnce(new Error("Blocked")),
      create = vi
        .fn(() => ({ state: "suspended", resume }) as unknown as AudioContext)
        .mockImplementationOnce(() => {
          throw new Error("Unavailable");
        }),
      audio = new SharedBellAudio(create);
    await audio.resume();
    await audio.resume();
    audio.ding();
    await audio.resume();
    expect(create).toHaveBeenCalledTimes(2);
    expect(resume).toHaveBeenCalledTimes(2);
  });
  it("lazily creates, resumes, and reuses one audio context", async () => {
    const oscillator = {
        frequency: { value: 0 },
        connect: vi.fn(),
        start: vi.fn(),
        stop: vi.fn(),
      },
      gain = {
        gain: {
          setValueAtTime: vi.fn(),
          exponentialRampToValueAtTime: vi.fn(),
        },
        connect: vi.fn(() => gain),
      },
      context = {
        state: "suspended",
        currentTime: 1,
        destination: {},
        resume: vi.fn(async () => {
          context.state = "running";
        }),
        createOscillator: vi.fn(() => oscillator),
        createGain: vi.fn(() => gain),
      },
      create = vi.fn(() => context as unknown as AudioContext),
      audio = new SharedBellAudio(create);
    audio.ding();
    expect(create).not.toHaveBeenCalled();
    await audio.resume();
    await audio.resume();
    expect(create).toHaveBeenCalledOnce();
    expect(context.resume).toHaveBeenCalledOnce();
    for (let i = 0; i < 30; i++) audio.ding();
    expect(context.createOscillator).toHaveBeenCalledOnce();
    context.currentTime = 1.2;
    audio.ding();
    expect(context.createOscillator).toHaveBeenCalledTimes(2);
  });
});

describe("websocket loss and resync", () => {
  it("ignores deltas until each connection establishes an authoritative snapshot", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock),
      socket = new FakeSocket(),
      client = new AgentWebSocketClient(
        "ws://test",
        store,
        () => socket,
        clock,
      );
    client.start();
    socket.open();
    socket.message(upsert(agent("blocked")));
    expect(store.snapshot().agents.size).toBe(0);
    socket.message(snapshot(agent("working")));
    socket.message(upsert(agent("blocked")));
    expect(store.snapshot().agents.get("a")?.state).toBe("blocked");
    client.stop();
  });
  it("surfaces a socket whose opening handshake never completes within three seconds", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock),
      sockets: FakeSocket[] = [];
    const client = new AgentWebSocketClient(
      "ws://test",
      store,
      () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      clock,
    );
    client.start();
    expect(store.snapshot().mode).toBe("connecting");
    clock.advance(2_899);
    expect(store.snapshot().mode).toBe("connecting");
    clock.advance(1);
    expect(store.snapshot().mode).toBe("disconnected");
    clock.advance(1_000);
    expect(sockets).toHaveLength(2);
    client.stop();
  });
  it("disconnects within three seconds, reconnects, and applies a fresh snapshot", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock),
      sockets: FakeSocket[] = [];
    const client = new AgentWebSocketClient(
      "ws://test",
      store,
      () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      clock,
    );
    client.start();
    sockets[0]!.open();
    sockets[0]!.message(snapshot(agent()));
    expect(store.snapshot().mode).toBe("live");
    clock.advance(2_900);
    expect(store.snapshot().mode).toBe("disconnected");
    sockets[0]!.closeEvent();
    clock.advance(1_000);
    expect(sockets).toHaveLength(2);
    sockets[1]!.open();
    sockets[1]!.message(snapshot(agent("idle", "b")));
    expect([...store.snapshot().agents.keys()]).toEqual(["b"]);
    expect(store.snapshot().mode).toBe("live");
    client.stop();
  });
  it("treats heartbeats as liveness without mutating agent state", () => {
    const clock = new FakeClock(),
      store = new AgentStore(clock),
      socket = new FakeSocket(),
      client = new AgentWebSocketClient(
        "ws://test",
        store,
        () => socket,
        clock,
      );
    client.start();
    socket.open();
    socket.message(snapshot(agent()));
    const lastUpdate = store.lastUpdateAt;
    const firstAgent = store.snapshot().agents.get("a");
    for (let i = 0; i < 3; i++) {
      clock.advance(2_000);
      socket.message({ version: 1, type: "heartbeat" });
    }
    expect(store.snapshot().mode).toBe("live");
    expect(store.lastUpdateAt).toBe(lastUpdate);
    expect(store.snapshot().agents.get("a")).toBe(firstAgent);
    client.stop();
  });
});

class FakeSocket implements SocketLike {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  close() {}
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  message(event: AgentStateEvent) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
  closeEvent() {
    this.onclose?.();
  }
}
