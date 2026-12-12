// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentRecord,
  AgentStateEvent,
} from "../../../protocol/generated/agent-state-event";
import snapshot from "../../../protocol/fixtures/snapshot.v1.json";
import unsupported from "../../../protocol/fixtures/snapshot-demo-unsupported.v1.json";
import provenance from "../../../protocol/fixtures/snapshot-provenance.v1.json";
import { blockedPlacements } from "../scene/geometry";
import { computeLayout } from "../scene/layout";
import { AgentStore, defaultSettings } from "../state/store";
import { AgentWebSocketClient, type SocketLike } from "../state/ws-client";
import {
  Chrome,
  DetailCard,
  ModeTreatment,
  SessionSummary,
  SettingsPanel,
  Tooltip,
} from "./Chrome";

afterEach(cleanup);
const record: AgentRecord = {
  id: "a",
  name: "refactor-auth",
  state: "working",
  progress: 0.5,
  stateEnteredAt: new Date().toISOString(),
  accentIndex: 1,
  model: "codex",
  workspace: "/work/app",
  session: { runtimeMs: 1_000, tickets: 2 },
};
describe("chrome interactions", () => {
  it("moves initial focus into settings and detail panels", () => {
    const { unmount } = render(
      <SettingsPanel
        settings={defaultSettings}
        onChange={() => {}}
        onClose={() => {}}
      />,
    );
    expect(screen.getByLabelText("Settings")).toBe(document.activeElement);
    unmount();
    render(
      <DetailCard
        agent={{
          ...record,
          latestPeriodAt: Date.parse(record.stateEnteredAt),
          clearing: null,
          answerReceivedUntil: null,
          history: [{ state: "working", startedAt: Date.now() }],
        }}
        onClose={() => {}}
      />,
    );
    expect(screen.getByLabelText("refactor-auth details")).toBe(
      document.activeElement,
    );
  });
  it("renders exact mode truth treatments", () => {
    const { rerender } = render(
      <ModeTreatment mode="empty" sourceStatus="connected" />,
    );
    expect(
      screen.getByText("Waiting for agents — start one in herdr"),
    ).toBeTruthy();
    rerender(
      <ModeTreatment
        mode="empty"
        sourceStatus="connected"
        inactiveScope={{
          id: "gone",
          label: "Removed Kitchen",
          unavailable: true,
        }}
      />,
    );
    expect(
      screen.getByText("Waiting for agents — start one in herdr"),
    ).toBeTruthy();
    expect(screen.queryByText("No agents in Kitchen One")).toBeNull();
    expect(screen.queryByText("Removed Kitchen is unavailable")).toBeNull();
    rerender(<ModeTreatment mode="demo" sourceStatus="unavailableSocket" />);
    expect(screen.getByText("DEMO SERVICE")).toBeTruthy();
    rerender(
      <ModeTreatment
        mode="demo"
        sourceStatus="unavailableSocket"
        intentionalPreview
      />,
    );
    expect(screen.getByRole("status").textContent).toContain(
      "Nothing here is real.",
    );
    expect(screen.getByRole("status").textContent).not.toContain(
      "socket unavailable",
    );
    rerender(<ModeTreatment mode="disconnected" sourceStatus="connected" />);
    const cold = screen.getByRole("alert").textContent;
    expect(cold).toContain("Waiting for the first update");
    expect(cold).not.toMatch(/last update|lost connection/i);
    rerender(
      <ModeTreatment
        mode="disconnected"
        sourceStatus="connected"
        lastUpdateAt={Date.now() - 14_000}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "Lost connection to Mise",
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "last update 14s ago",
    );
    rerender(
      <ModeTreatment
        mode="disconnected"
        sourceStatus="connected"
        disconnectReason="incompatibleFeed"
        lastUpdateAt={Date.now() - 14_000}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "Browser received an incompatible Mise feed",
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "Waiting for a compatible snapshot",
    );
    expect(screen.getByRole("alert").textContent).not.toContain(
      "Lost connection to Mise",
    );
  });
  it("shows actionable source diagnostics without conflating malformed input", () => {
    const { rerender } = render(
      <ModeTreatment
        mode="demo"
        sourceStatus="unavailableSocket"
        sourceDiagnostic={null}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain(
      "socket unavailable",
    );
    rerender(
      <ModeTreatment
        mode="demo"
        sourceStatus="unsupportedProtocol"
        sourceDiagnostic={{
          observedProtocol: 23,
          supportedProtocols: [17, 19, 20, 21, 22],
          nextAction:
            "upgrade or downgrade Herdr to a tested release, then retry",
        }}
      />,
    );
    const unsupported = screen.getByRole("status").textContent ?? "";
    expect(unsupported).toContain("observed 23");
    expect(unsupported).toContain("supported: 17, 19, 20, 21, 22");
    expect(unsupported).toContain("upgrade or downgrade Herdr");
    rerender(
      <ModeTreatment
        mode="demo"
        sourceStatus="incompatibleResponse"
        sourceDiagnostic={null}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain(
      "incompatible response",
    );
    expect(screen.getByRole("status").textContent).not.toContain("observed 23");
    rerender(
      <ModeTreatment
        mode="demo"
        sourceStatus="incompatibleResponse"
        sourceDiagnostic={{
          observedProtocol: 20,
          supportedProtocols: [17, 19, 20, 21, 22],
          nextAction: "ensure terminal identities are unique, then retry",
        }}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain(
      "ensure terminal identities are unique, then retry",
    );
    rerender(
      <ModeTreatment
        mode="disconnected"
        disconnectReason="sourceUnavailable"
        sourceStatus="incompatibleResponse"
        sourceDiagnostic={{
          observedProtocol: 20,
          supportedProtocols: [17, 19, 20, 21, 22],
          nextAction: "ensure terminal identities are unique, then retry",
        }}
        lastUpdateAt={Date.now() - 1_000}
      />,
    );
    expect(screen.getByRole("alert").textContent).toContain(
      "ensure terminal identities are unique, then retry",
    );
  });
  it("round-trips settings controls", () => {
    const change = vi.fn(),
      close = vi.fn();
    render(
      <SettingsPanel
        settings={defaultSettings}
        onChange={change}
        onClose={close}
      />,
    );
    fireEvent.click(screen.getByRole("switch", { name: "Service bell" }));
    expect(change).toHaveBeenCalledWith({ sound: true });
    const atmosphere = screen.getByRole("switch", { name: "Atmosphere" });
    expect(atmosphere.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(atmosphere);
    expect(change).toHaveBeenCalledWith({ atmosphere: false });
    fireEvent.click(screen.getByRole("button", { name: "Dinner" }));
    expect(change).toHaveBeenCalledWith({ theme: "dark" });
    expect(
      screen.getByText(
        "Also applies to dishes already plated, preserving elapsed time",
      ),
    ).toBeTruthy();
    for (const [label, key, times] of [
      ["Done timeout", "doneTimeoutMs", [300_000, 600_000, 1_200_000]],
      ["Faster bell after", "escalationFastMs", [30_000, 60_000, 120_000]],
      [
        "Screen-edge glow after",
        "escalationVignetteMs",
        [180_000, 300_000, 600_000],
      ],
    ] as const) {
      const select = screen.getByRole<HTMLSelectElement>("combobox", {
        name: label,
      });
      expect(Array.from(select.options, (o) => Number(o.value))).toEqual(times);
      for (const ms of times) {
        fireEvent.change(select, { target: { value: String(ms) } });
        expect(change).toHaveBeenLastCalledWith({ [key]: ms });
      }
    }
    fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
    expect(close).toHaveBeenCalledOnce();
  });
});
it("guides the first connection and keeps panels exclusive", () => {
  const store = new AgentStore();
  store.apply({
    version: 1,
    type: "snapshot",
    mode: "live",
    sourceStatus: "connected",
    agents: [record],
  });
  store.select("a");
  const props = {
      store,
      tooltipAgentId: "a",
      focusedId: null,
      hits: [
        {
          kind: "station" as const,
          id: "a",
          rect: { x: 10, y: 100, width: 80, height: 50 },
        },
      ],
      panel: null,
      onClosePanel: () => {},
      onOpenPanel: () => {},

      view: "kitchen" as const,
      onToggleFreezer: () => {},
      onNextBlocked: () => {},
    },
    { rerender } = render(<Chrome {...props} />);
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(screen.getByLabelText("refactor-auth details")).toBeTruthy();
  expect(store.snapshot().selectedId).toBe("a");
  fireEvent.click(screen.getByRole("button", { name: "Close panel" }));
  expect(store.snapshot().selectedId).toBeNull();
  rerender(<Chrome {...props} />);
  expect(screen.queryByRole("note")).toBeNull();
  expect(screen.getByRole("tooltip").textContent).toContain(
    "Working — on the fire",
  );
  store.select("a");
  rerender(<Chrome {...props} panel="settings" />);
  expect(screen.getByLabelText("Settings")).toBeTruthy();
  expect(screen.queryByLabelText("refactor-auth details")).toBeNull();
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(document.querySelectorAll("aside.panel")).toHaveLength(1);
  store.select(null);
  store.apply({
    version: 1,
    type: "snapshot",
    mode: "demo",
    sourceStatus: "unavailableSocket",
    agents: [],
  });
  rerender(<ModeTreatment {...store.snapshot()} />);
  expect(screen.queryByRole("note")).toBeNull();
  expect(screen.getByRole("status").textContent).toContain("HERDR_SOCKET_PATH");
  expect(screen.getByRole("status").textContent).toContain(
    "herdr-mise --diagnostic",
  );
  store.destroy();
});
describe("chrome interactions", () => {
  it("exposes a native boolean freezer toggle", () => {
    const store = new AgentStore(),
      toggle = vi.fn();
    store.apply({
      version: 1,
      type: "snapshot",
      mode: "live",
      sourceStatus: "connected",
      agents: [{ ...record, state: "blocked" }],
    });
    render(
      <Chrome
        store={store}
        tooltipAgentId={null}
        focusedId={null}
        hits={[]}
        panel={null}
        onClosePanel={() => {}}
        onOpenPanel={() => {}}
        view="freezer"
        onToggleFreezer={toggle}
        onNextBlocked={() => {}}
      />,
    );
    const button = screen.getByRole("button", { name: "Freezer" });
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: "Next blocked: refactor-auth",
      }).disabled,
    ).toBe(false);
    fireEvent.click(button);
    expect(toggle).toHaveBeenCalledOnce();
  });
  it("shows observed service counts and names the next blocked target", () => {
    const store = new AgentStore(),
      next = vi.fn(),
      oldest = {
        ...record,
        id: "oldest",
        name: "Oldest cook",
        workspaceId: "one",
        state: "blocked" as const,
        stateEnteredAt: new Date(Date.now() - 60_000).toISOString(),
      },
      outside = {
        ...oldest,
        id: "outside",
        name: "Outside cook",
        workspaceId: "two",
        stateEnteredAt: new Date(Date.now() - 120_000).toISOString(),
      };
    store.apply({
      version: 1,
      type: "snapshot",
      mode: "live",
      sourceStatus: "connected",
      agents: [oldest, { ...record, id: "newer", workspaceId: "one" }, outside],
      workspaces: [
        { id: "one", label: "One" },
        { id: "two", label: "Two" },
      ],
    });
    store.selectWorkspace("one");
    render(
      <Chrome
        store={store}
        tooltipAgentId={null}
        focusedId={null}
        hits={[]}
        panel={null}
        onClosePanel={() => {}}
        onOpenPanel={() => {}}
        view="kitchen"
        onToggleFreezer={() => {}}
        onNextBlocked={next}
      />,
    );
    const summary = screen.getByRole("region", {
      name: "Observed service summary",
    });
    expect(summary.textContent).toContain("Working: 1");
    expect(summary.textContent).toContain("Blocked: 1");
    expect(summary.textContent).toContain("Oldest blocked: Oldest cook");
    expect(summary.textContent).not.toContain("Outside cook");
    // Secondary qualifiers stay out of the way when they restate the obvious.
    expect(summary.textContent).not.toContain("Shown:");
    expect(summary.textContent).not.toContain("Hidden plated:");
    // Zero-valued counts are muted in CSS but remain readable to assistive tech.
    const emptyCounts = [...summary.querySelectorAll(".chromeCountEmpty")];
    expect(emptyCounts).toHaveLength(2);
    for (const span of emptyCounts) expect(span.textContent).toMatch(/: 0$/);
    // Attention leads: blocked before working, oldest before the next action.
    const readingOrder = (summary.textContent ?? "").toLowerCase();
    expect(readingOrder.indexOf("blocked")).toBeLessThan(
      readingOrder.indexOf("working"),
    );
    const button = screen.getByRole("button", {
      name: "Next blocked: Oldest cook",
    });
    expect(button.getAttribute("aria-describedby")).toBe("blocked-summary");
    expect(button.closest("[aria-live]")).toBeNull();
    fireEvent.click(button);
    expect(next).toHaveBeenCalledOnce();
  });
});
it("orders attention first and hides uninformative chrome without losing accessible counts", () => {
  const store = new AgentStore(),
    props = {
      store,
      tooltipAgentId: null,
      focusedId: null,
      hits: [],
      panel: null,
      onClosePanel: () => {},
      onOpenPanel: () => {},

      view: "kitchen" as const,
      onToggleFreezer: () => {},
      onNextBlocked: () => {},
    };
  const { rerender } = render(<Chrome {...props} />);
  store.apply({
    version: 1,
    type: "snapshot",
    mode: "live",
    sourceStatus: "connected",
    agents: [
      {
        ...record,
        id: "blocked",
        name: "Blocked cook",
        paneId: "pane-28",
        state: "blocked",
        stateEnteredAt: new Date(Date.now() - 30_000).toISOString(),
      },
      { ...record, id: "working", name: "Working cook" },
    ],
  });
  rerender(<Chrome {...props} />);
  const strip = screen.getByRole("region", {
    name: "Observed service summary",
  });
  expect(strip.textContent).toContain("pane-28");
  expect(
    screen
      .getByRole("button", { name: /Next blocked: Blocked cook.*pane-28/ })
      .getAttribute("aria-keyshortcuts"),
  ).toBe("B");
  // Blocked attention is first in the DOM, not merely first by CSS order.
  expect(strip.firstElementChild?.textContent?.toLowerCase()).toContain(
    "blocked",
  );
  // Zero-valued counts remain in the accessibility tree as muted spans.
  const empty = [...strip.querySelectorAll(".chromeCountEmpty")];
  expect(empty.length).toBeGreaterThan(0);
  for (const span of empty) expect(span.textContent).toMatch(/0/);
  // Nothing restates "all shown" or "nothing hidden".
  expect(strip.textContent).not.toContain("Shown:");
  expect(strip.textContent).not.toContain("Hidden plated:");

  // With nothing blocked the attention action gives way to calm copy, not a
  // disabled button.
  store.apply({
    version: 1,
    type: "snapshot",
    mode: "live",
    sourceStatus: "connected",
    agents: [{ ...record, id: "working", name: "Working cook" }],
  });
  rerender(<Chrome {...props} />);
  expect(screen.getByText("All quiet")).toBeTruthy();
  store.setDisconnected();
  rerender(<Chrome {...props} />);
  expect(strip.textContent).not.toContain("All quiet");
  expect(screen.queryByRole("button", { name: /^Next blocked:/ })).toBeNull();
  store.destroy();
});
describe("chrome interactions", () => {
  it("keeps an unknown final state and unavailable tickets through replay", () => {
    const store = new AgentStore();
    store.apply(provenance as AgentStateEvent);
    const ended = { ...provenance.agents[0]!, state: "ended" as const };
    for (let i = 0; i < 2; i++)
      store.apply({
        version: 1,
        type: "delta",
        mode: "live",
        operation: "upsert",
        agent: ended,
      });
    const { board } = store.snapshot();
    expect(board).toHaveLength(1);
    render(<SessionSummary entry={board[0]!} onClose={vi.fn()} />);
    expect(screen.queryByText(/Idle/)).toBeNull();
    expect(screen.getByText("Unknown state")).toBeTruthy();
    expect(board[0]!.session.ticketsAvailable).toBe(false);
    expect(screen.queryByText("Tickets served")).toBeNull();
    store.destroy();
  });
  it("closes a selected demo session summary on live recovery", () => {
    const store = new AgentStore();
    store.apply({
      version: 1,
      type: "snapshot",
      mode: "demo",
      sourceStatus: "unavailableSocket",
      agents: [record],
    });
    store.apply({
      version: 1,
      type: "delta",
      mode: "demo",
      operation: "upsert",
      agent: { ...record, state: "ended" },
    });
    store.select(store.snapshot().board[0]!.id);
    const props = {
        store,
        tooltipAgentId: null,
        focusedId: null,
        hits: [],
        panel: null,
        onClosePanel: () => {},
        onOpenPanel: () => {},

        view: "kitchen" as const,
        onToggleFreezer: () => {},
        onNextBlocked: () => {},
      },
      { rerender } = render(<Chrome {...props} />);
    expect(screen.getByLabelText("refactor-auth session summary")).toBeTruthy();

    store.apply(snapshot as AgentStateEvent);
    rerender(<Chrome {...props} />);
    expect(screen.queryByLabelText("refactor-auth session summary")).toBeNull();
    expect(store.snapshot().selectedId).toBeNull();
    store.destroy();
  });
  it("offers duplicate workspace scopes and reveals blocked elsewhere with restored focus", () => {
    const store = new AgentStore();
    store.apply({
      version: 1,
      type: "snapshot",
      mode: "live",
      sourceStatus: "connected",
      agents: [
        { ...record, workspaceId: "workspace-one" },
        { ...record, id: "b", state: "blocked", workspaceId: "workspace-two" },
      ],
      workspaces: [
        { id: "workspace-one", label: "/srv/same" },
        { id: "other-workspace-one", label: "/other/same" },
        { id: "third", label: "/srv/All" },
        { id: "workspace-two", label: String.raw`C:\srv\same` },
      ],
    });
    store.selectWorkspace("workspace-one");
    const props = {
        store,
        tooltipAgentId: null,
        focusedId: null,
        hits: [],
        panel: null,
        onClosePanel: () => {},
        onOpenPanel: () => {},

        view: "kitchen" as const,
        onToggleFreezer: () => {},
        onNextBlocked: () => {},
      },
      { rerender } = render(<Chrome {...props} />),
      select = screen.getByRole("combobox", { name: "Workspace" });
    expect(
      screen.getAllByRole("option").map((option) => option.textContent),
    ).toEqual([
      "All",
      "same (workspace-one)",
      "same (other-workspace-one)",
      "All (third)",
      "same (workspace-two)",
    ]);
    const showAll = screen.getByRole("button", {
      name: "1 blocked elsewhere — Show all",
    });
    expect(screen.queryByText(/All quiet/)).toBeNull();
    fireEvent.keyDown(select, { key: "Tab" });
    expect(document.activeElement).toBe(showAll);
    fireEvent.click(showAll);
    rerender(<Chrome {...props} />);
    expect(store.snapshot().scope).toBeNull();
    expect(document.activeElement).toBe(select);
  });
  it.each([
    ["blocked", "Blocked — waiting"],
    ["working", "Working — on the fire"],
    ["done", "Done — plated"],
  ] as const)(
    "renders a truthful %s session ending without fabricated history or Herdr action",
    (finalState, label) => {
      const close = vi.fn();
      render(
        <SessionSummary
          entry={{
            id: 1,
            sourceId: "a",
            name: "agent",
            accentIndex: 0,
            session: { runtimeMs: 1_000, tickets: 0 },
            endedAt: Date.now(),
            finalState,
          }}
          onClose={close}
        />,
      );
      expect(screen.getByText(label)).toBeTruthy();
      expect(screen.getByText("Mise time")).toBeTruthy();
      expect(screen.queryByText("Tickets served")).toBeNull();
      expect(screen.getByText("Ended at")).toBeTruthy();
      expect(screen.getByText("Final state")).toBeTruthy();
      expect(screen.queryByLabelText("Observed in Mise")).toBeNull();
      expect(screen.queryByText(/View transcript in herdr/i)).toBeNull();
      expect(document.querySelector('a[href^="herdr://session/"]')).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Close panel" }));
      expect(close).toHaveBeenCalledOnce();
      cleanup();
    },
  );
  it("shows the same wait in the tooltip and details when the tab opened later", () => {
    const agent = {
        ...record,
        paneId: "pane-28",
        stateEnteredAt: new Date(Date.now() - 181_000).toISOString(),
        state: "blocked" as const,
        latestPeriodAt: Date.parse(record.stateEnteredAt),
        clearing: null,
        answerReceivedUntil: null,
        history: [{ state: "blocked" as const, startedAt: Date.now() }],
      },
      ids = Array.from({ length: 12 }, (_, i) => (i === 5 ? "a" : String(i))),
      hit = {
        kind: "station" as const,
        id: "a",
        rect: { x: 10, y: 10, width: 80, height: 50 },
        blockedPlacement: blockedPlacements(
          computeLayout(1280, 720, ids),
          ids,
        ).get("a"),
      };
    const { unmount } = render(<Tooltip agent={agent} hit={hit} />);
    const tooltip = screen.getByRole("tooltip");
    expect(tooltip.id).toBe("station-tooltip-a");
    expect(tooltip.textContent).toContain("pane-28");
    expect(tooltip.textContent).toContain("Blocked — waiting at station");
    expect(tooltip.textContent).toMatch(/3m \ds observed/);
    unmount();
    render(<DetailCard agent={agent} hit={hit} onClose={() => {}} />);
    expect(screen.getByText("Mise time")).toBeTruthy();
    expect(
      screen.getByText("Observed wait").nextElementSibling?.textContent,
    ).toMatch(/^3m \ds$/);
    expect(screen.queryByText("Upstream session age")).toBeNull();
    expect(
      screen.getByText("BLOCKED — WAITING AT STATION · QUEUE 6 OF 12"),
    ).toBeTruthy();
  });
  it("renders live-agent facts and history without a Herdr action or attach hint", () => {
    const now = Date.now(),
      close = vi.fn();
    render(
      <DetailCard
        agent={{
          ...record,
          workspace: "/work/\u001bapp",
          agentKind: "co\u0085dex",
          stateEnteredAt: new Date(now - 10_000).toISOString(),
          latestPeriodAt: now - 10_000,
          clearing: null,
          answerReceivedUntil: null,
          history: [
            { state: "idle", startedAt: now - 60_000 },
            { state: "working", startedAt: now - 10_000 },
          ],
        }}
        onClose={close}
      />,
    );
    expect(screen.getByRole("heading", { name: "refactor-auth" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "app" })).toBeNull();
    expect(screen.getByText("app")).toBeTruthy();
    expect(screen.getByText("codex")).toBeTruthy();
    expect(screen.getByText("Tickets this session")).toBeTruthy();
    expect(screen.getByLabelText("Observed in Mise")).toBeTruthy();
    expect(
      screen.getByRole("list", { name: "Mise observation history" }),
    ).toBeTruthy();
    const changes = screen.getAllByRole("listitem");
    expect(changes).toHaveLength(2);
    expect(changes[0]?.textContent).toContain("Working — on the fire");
    expect(changes[1]?.textContent).toContain("Idle — prepping");
    expect(changes[0]?.querySelector("time")?.dateTime).toBe(
      new Date(now - 10_000).toISOString(),
    );
    expect(screen.queryByText(/Open in herdr/i)).toBeNull();
    expect(screen.queryByText(/herdr attach/i)).toBeNull();
    expect(document.querySelector('a[href^="herdr://agent/"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close panel" }));
    expect(close).toHaveBeenCalledOnce();
  });
  it.each([false, true])(
    "shows zero tickets only when measured (available %s)",
    (ticketsAvailable) => {
      render(
        <DetailCard
          agent={{
            ...record,
            model: "",
            workspace: "",
            session: { ...record.session, tickets: 0, ticketsAvailable },
            latestPeriodAt: Date.parse(record.stateEnteredAt),
            clearing: null,
            answerReceivedUntil: null,
            history: [{ state: "working", startedAt: Date.now() }],
          }}
          onClose={() => {}}
        />,
      );
      expect(
        screen.getByText("Workspace").nextElementSibling?.textContent,
      ).toBe("Unavailable");
      expect(
        screen.queryByText("Tickets this session")?.nextElementSibling
          ?.textContent,
      ).toBe(ticketsAvailable ? "0" : undefined);
    },
  );
});

it("copies the exact pane locator and announces clipboard failure", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  const agent = {
    ...record,
    paneId: "pane-🥘-exact",
    agentKind: "codex",
    latestPeriodAt: Date.parse(record.stateEnteredAt),
    clearing: null,
    answerReceivedUntil: null,
    history: [{ state: "working" as const, startedAt: Date.now() }],
  };
  const { rerender } = render(<DetailCard agent={agent} onClose={() => {}} />);
  expect(screen.getByRole("button", { name: "Copy locator" }).textContent).toBe(
    "Copy",
  );
  expect(screen.getByLabelText(/^Pane locator value:/).tabIndex).toBe(0);
  const copy = screen.getByRole("button", { name: "Copy locator" });
  fireEvent.click(copy);
  fireEvent.click(copy);
  expect(writeText).toHaveBeenCalledOnce();
  expect(copy.getAttribute("aria-disabled")).toBe("true");
  expect(await screen.findByText("Locator copied")).toBeTruthy();
  expect(writeText).toHaveBeenCalledWith("pane-🥘-exact");
  expect(screen.getByText("Attempt 1:")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Copy locator" }));
  expect(await screen.findByText("Attempt 2:")).toBeTruthy();

  rerender(
    <DetailCard
      agent={{ ...agent, paneId: "pane-🥘-moved" }}
      onClose={() => {}}
    />,
  );
  expect(screen.queryByText("Locator copied")).toBeNull();

  writeText.mockRejectedValueOnce(new Error("denied"));
  fireEvent.click(screen.getByRole("button", { name: "Copy locator" }));
  expect(await screen.findByText(/Copy failed/)).toBeTruthy();
  expect(screen.getByText("Attempt 3:")).toBeTruthy();
  expect(screen.getByText("pane-🥘-moved")).toBeTruthy();
  rerender(
    <DetailCard agent={{ ...agent, paneId: undefined }} onClose={() => {}} />,
  );
  expect(screen.queryByRole("button", { name: "Copy locator" })).toBeNull();
  expect(screen.getAllByText("Unavailable").length).toBeGreaterThan(0);
});

it("shows contextual first live connection steps without misdiagnosing preview or browser errors", () => {
  const store = new AgentStore(),
    socket = new FakeSocket(),
    client = new AgentWebSocketClient("ws://test", store, () => socket);
  client.start();
  socket.open();
  socket.message(unsupported);
  const treatment = (extra = {}) => {
    const state = store.snapshot();
    return (
      <ModeTreatment
        mode={state.mode}
        sourceStatus={state.sourceStatus}
        sourceDiagnostic={state.sourceDiagnostic}
        {...extra}
      />
    );
  };
  const { rerender } = render(treatment());
  expect(screen.getByRole("status").textContent).toContain("observed 23");
  expect(screen.getByRole("status").textContent).toContain(
    "supported: 17, 19, 20, 21, 22",
  );
  expect(screen.getByRole("status").textContent).toContain(
    unsupported.sourceDiagnostic.nextAction,
  );
  expect(screen.getByRole("status").textContent).toContain(
    "herdr-mise --diagnostic",
  );
  rerender(treatment({ sourceDiagnostic: null }));
  expect(screen.getByRole("status").textContent).toContain(
    "use a tested release",
  );
  expect(screen.getByRole("status").textContent).not.toContain("observed 23");
  for (const [sourceStatus, copy] of [
    [
      "unavailableSocket",
      "Start Herdr. Check or unset an incorrect HERDR_SOCKET_PATH",
    ],
    ["timeout", "Check that Herdr responds"],
    ["incompatibleResponse", "Herdr returned an incompatible response"],
  ] as const) {
    socket.message({
      ...unsupported,
      sourceStatus,
      sourceDiagnostic: undefined,
    });
    rerender(treatment());
    expect(screen.getByRole("status").textContent).toContain(copy);
    expect(screen.getByRole("status").textContent).toContain(
      "herdr-mise --diagnostic",
    );
    expect(screen.getByRole("status").textContent).not.toContain("observed 23");
    if (sourceStatus === "incompatibleResponse")
      expect(screen.getByRole("status").textContent).not.toContain(
        "did not respond in time",
      );
  }
  rerender(treatment({ intentionalPreview: true }));
  expect(screen.getByRole("status").textContent).toContain(
    "Nothing here is real.",
  );
  expect(screen.getByRole("status").textContent).not.toContain(
    "herdr-mise --diagnostic",
  );
  rerender(
    treatment({ mode: "disconnected", disconnectReason: "incompatibleFeed" }),
  );
  expect(screen.getByRole("alert").textContent).toContain(
    "Update or restart Mise",
  );
  expect(screen.getByRole("alert").textContent).not.toContain(
    "herdr-mise --diagnostic",
  );
  expect(screen.getByRole("alert").textContent).not.toContain("Herdr returned");
  socket.message(snapshot);
  rerender(treatment());
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  socket.message({ ...snapshot, agents: [] });
  rerender(treatment());
  expect(screen.getByRole("status").textContent).toBe(
    "Waiting for agents — start one in herdr",
  );
  client.stop();
  store.destroy();
});
describe("chrome interactions", () => {
  it("renders fixture-decoded unknown provenance without an idle history label", () => {
    const store = new AgentStore(),
      socket = new FakeSocket(),
      client = new AgentWebSocketClient("ws://test", store, () => socket);
    client.start();
    socket.open();
    socket.message(provenance);
    render(
      <DetailCard
        agent={store.snapshot().agents.get("fictional-unknown")!}
        onClose={() => {}}
      />,
    );
    expect(screen.getByText("UNKNOWN — AT PREP")).toBeTruthy();
    expect(screen.getByRole("listitem").textContent).toContain("Unknown state");
    expect(screen.queryByText(/Idle/)).toBeNull();
    expect(screen.getByText("Mise time")).toBeTruthy();
    expect(screen.queryByText("Tickets this session")).toBeNull();
    expect(screen.getByText("Pane").nextElementSibling?.textContent).toBe(
      "Unavailable",
    );
    client.stop();
    store.destroy();
  });
  it("renders a stale-socket gap and a fresh observation without a resumed cue", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const store = new AgentStore(),
      sockets: FakeSocket[] = [],
      client = new AgentWebSocketClient("ws://test", store, () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      }),
      observed = {
        ...provenance,
        agents: [
          {
            ...provenance.agents[0],
            state: "blocked" as const,
            stateKnown: true,
          },
        ],
      };
    client.start();
    sockets[0]!.open();
    sockets[0]!.message(observed);
    vi.advanceTimersByTime(2_900);
    const view = render(
      <DetailCard
        agent={store.snapshot().agents.get("fictional-unknown")!}
        onClose={() => {}}
      />,
    );
    expect(screen.getByText("Paused during gap")).toBeTruthy();
    vi.advanceTimersByTime(1_000);
    sockets[1]!.open();
    sockets[1]!.message({
      ...observed,
      agents: [
        {
          ...observed.agents[0],
          state: "working",
          stateEnteredAt: "2026-09-05T00:01:00Z",
        },
      ],
    });
    const agent = store.snapshot().agents.get("fictional-unknown")!;
    view.rerender(<DetailCard agent={agent} onClose={() => {}} />);
    const changes = screen.getAllByRole("listitem");
    expect(changes).toHaveLength(3);
    expect(changes[0]?.textContent).toContain("Working — on the fire");
    expect(changes[1]?.textContent).toContain("Disconnected gap");
    expect(changes[2]?.textContent).toContain("Blocked — waiting");
    expect(agent.answerReceivedUntil).toBeNull();
    client.stop();
    store.destroy();
    vi.useRealTimers();
  });
  it("shows DEMO SERVICE for an empty unsupported websocket snapshot", () => {
    const store = new AgentStore(),
      socket = new FakeSocket(),
      client = new AgentWebSocketClient("ws://test", store, () => socket);
    client.start();
    socket.open();
    socket.message(unsupported);
    const state = store.snapshot();
    render(
      <ModeTreatment
        mode={state.mode}
        sourceStatus={state.sourceStatus}
        sourceDiagnostic={state.sourceDiagnostic}
      />,
    );
    expect(screen.getByText("DEMO SERVICE")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("observed 23");
    expect(
      screen.queryByText("Waiting for agents — start one in herdr"),
    ).toBeNull();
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
  message(event: unknown) {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
}
