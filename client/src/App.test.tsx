// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { AgentRecord } from "../../protocol/generated/agent-state-event";
import attentionFixture from "../../protocol/fixtures/snapshot.v1.json";
import beforeMove from "../../server/tests/fixtures/snapshot-herdr-0.8.2-p20.json";
import afterMove from "../../server/tests/fixtures/snapshot-herdr-0.8.2-p20-moved.json";
const sceneFocus = vi.hoisted(() => vi.fn());
const sceneFailure = vi.hoisted(() => ({ enabled: false }));
vi.mock("./scene/kitchen-scene", () => ({
  KitchenScene: class {
    init() {
      return sceneFailure.enabled
        ? Promise.reject(new Error("renderer"))
        : Promise.resolve();
    }
    destroy() {}
    setView() {}
    focus = sceneFocus;
    hitTest() {
      return undefined;
    }
    metrics() {
      return { drawCalls: 0 };
    }
  },
}));
import { App } from "./App";
import { SemanticStationControls } from "./chrome/SemanticStationControls";
import { clientStore } from "./runtime";
import {
  freezerAnnouncement,
  freezerNames,
  humanStateWords,
  nextBlockedAgent,
  semanticStationLabel,
  type SemanticAgent,
} from "./state/semantic-stations";
import { AgentStore, BOARD_LIMIT } from "./state/store";
import { isGlobalEscape, isInteractiveKeyboardTarget } from "./keyboard";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }
  close() {}
}

const hiddenDescriptor = Object.getOwnPropertyDescriptor(document, "hidden");
afterEach(() => {
  cleanup();
  if (hiddenDescriptor)
    Object.defineProperty(document, "hidden", hiddenDescriptor);
  else Reflect.deleteProperty(document, "hidden");
  vi.unstubAllGlobals();
  FakeWebSocket.instances = [];
  sceneFocus.mockClear();
  sceneFailure.enabled = false;
  clientStore.select(null);
  clientStore.apply({
    version: 1,
    type: "delta",
    mode: "live",
    operation: "remove",
    agentId: beforeMove.agents[0]!.terminal_id,
  });
  clientStore.apply({
    version: 1,
    type: "snapshot",
    mode: "demo",
    sourceStatus: "connected",
    agents: [],
  });
  clientStore.apply({
    version: 1,
    type: "snapshot",
    mode: "live",
    sourceStatus: "connected",
    agents: [],
  });
  clientStore.setSettings({
    doneTimeoutMs: 600_000,
    desktopNotifications: false,
  });
  vi.useRealTimers();
});

const panelAgent = (id: string, name: string): AgentRecord => ({
  id,
  name,
  state: "working",
  progress: null,
  stateEnteredAt: "2026-08-13T12:00:00Z",
  accentIndex: 0,
  model: "codex",
  workspace: "/work",
  session: { runtimeMs: 1_000, tickets: 1 },
});

it("counts only UTF-8 bytes received while the stats panel is open", () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeWebSocket);
  render(<App />);
  const socket = FakeWebSocket.instances.at(-1)!;
  const send = (data: string) => act(() => socket.onmessage?.({ data }));
  const toggle = () => fireEvent.keyDown(window, { key: "s" });
  const frame = JSON.stringify({
    ...attentionFixture,
    agents: [{ ...attentionFixture.agents[0]!, name: "Mise 🥕" }],
  });
  send(JSON.stringify(attentionFixture));
  toggle();
  send(frame);
  act(() => vi.advanceTimersByTime(1_000));
  expect(screen.getByLabelText("Performance statistics").textContent).toContain(
    "socket " + new TextEncoder().encode(frame).byteLength + " B/s",
  );
  toggle();
  send(frame);
  toggle();
  act(() => vi.advanceTimersByTime(1_000));
  expect(screen.getByLabelText("Performance statistics").textContent).toContain(
    "socket 0 B/s",
  );
});

it("requests desktop notification permission only from an explicit enable gesture", async () => {
  vi.stubGlobal("WebSocket", FakeWebSocket);
  let resolve!: (value: NotificationPermission) => void;
  const requestPermission = vi.fn(
    () =>
      new Promise<NotificationPermission>((done) => {
        resolve = done;
      }),
  );
  vi.stubGlobal("Notification", { permission: "default", requestPermission });
  const view = render(<App />);
  expect(requestPermission).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
  const toggle = screen.getByRole("switch", { name: "Desktop notifications" });
  toggle.focus();
  await userEvent.keyboard("{Enter}");
  expect(requestPermission).toHaveBeenCalledOnce();
  expect(
    screen.getByText(/Waiting for browser permission/).getAttribute("role"),
  ).toBe("status");
  await act(async () => resolve("granted"));
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  expect(requestPermission).toHaveBeenCalledTimes(2);
  expect(screen.getByText(/cancelled/).getAttribute("role")).toBe("status");
  await act(async () => resolve("granted"));
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(toggle);
  view.unmount();
  await act(async () => resolve("granted"));
  expect(clientStore.snapshot().settings.desktopNotifications).toBe(false);
  vi.stubGlobal(
    "Notification",
    class {
      static permission = "granted";
      constructor() {
        throw new Error("OS endpoint unavailable");
      }
    },
  );
  let hidden = false;
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hidden,
  });
  render(<App />);
  const socket = FakeWebSocket.instances.at(-1)!;
  act(() => {
    socket.onopen?.();
    socket.onmessage?.({ data: JSON.stringify(attentionFixture) });
  });
  fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
  const enabledToggle = screen.getByRole("switch", {
    name: "Desktop notifications",
  });
  fireEvent.click(enabledToggle);
  expect(enabledToggle.getAttribute("aria-checked")).toBe("true");
  vi.useFakeTimers();
  hidden = true;
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  act(() =>
    socket.onmessage?.({
      data: JSON.stringify({
        ...attentionFixture,
        agents: [
          {
            ...attentionFixture.agents[0],
            state: "blocked",
            stateEnteredAt: "2026-08-13T12:00:01Z",
            progress: null,
          },
          attentionFixture.agents[1],
        ],
      }),
    }),
  );
  act(() => vi.advanceTimersByTime(100));
  expect(screen.getByRole("status").textContent).toMatch(
    /Last notification delivery failed/,
  );
  (Notification as unknown as { permission: string }).permission = "denied";
  fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
  fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
  expect(
    screen
      .getByRole("switch", { name: "Desktop notifications" })
      .getAttribute("aria-checked"),
  ).toBe("true");
  expect(screen.getByRole("status").textContent).toMatch(
    /Browser permission does not allow notifications/,
  );
});

it("keeps desktop notifications off when permission is unavailable, denied or rejects", async () => {
  vi.stubGlobal("WebSocket", FakeWebSocket);
  const view = render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
  const toggle = screen.getByRole("switch", { name: "Desktop notifications" });
  vi.stubGlobal("Notification", undefined);
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  vi.stubGlobal("Notification", {
    permission: "denied",
    requestPermission: vi.fn(),
  });
  fireEvent.click(toggle);
  expect(Notification.requestPermission).not.toHaveBeenCalled();
  vi.stubGlobal("Notification", {
    permission: "default",
    requestPermission: () => Promise.reject(new Error("blocked")),
  });
  await act(async () => fireEvent.click(toggle));
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  view.unmount();
});

it("initial selection while settings is open replaces it with focused details", () => {
  vi.stubGlobal("WebSocket", FakeWebSocket);
  clientStore.apply({
    version: 1,
    type: "snapshot",
    mode: "live",
    sourceStatus: "connected",
    agents: [panelAgent("a", "Alpha")],
  });
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
  act(() => clientStore.select("a"));
  expect(screen.queryByLabelText("Settings")).toBeNull();
  expect(document.querySelectorAll("aside.panel")).toHaveLength(1);
  expect(document.activeElement).toBe(screen.getByLabelText("Alpha details"));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Open settings" }),
  );
});

it("settings selection replaces settings with agent details in one action", () => {
  vi.stubGlobal("WebSocket", FakeWebSocket);
  clientStore.apply({
    version: 1,
    type: "snapshot",
    mode: "live",
    sourceStatus: "connected",
    agents: [panelAgent("a", "Alpha"), panelAgent("b", "Beta")],
  });
  render(<App />);
  const alpha = screen.getByRole("button", { name: /Alpha, Working/ });
  fireEvent.click(alpha);
  expect(document.activeElement).toBe(screen.getByLabelText("Alpha details"));
  fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
  expect(clientStore.snapshot().selectedId).toBeNull();
  expect(document.activeElement).toBe(screen.getByLabelText("Settings"));
  fireEvent.click(alpha);
  expect(screen.queryByLabelText("Settings")).toBeNull();
  expect(document.querySelectorAll("aside.panel")).toHaveLength(1);
  expect(document.activeElement).toBe(screen.getByLabelText("Alpha details"));
  expect(document.querySelector(".canvasHost.dimmed")).toBeNull();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByLabelText("Alpha details")).toBeNull();
  expect(document.activeElement).toBe(alpha);
  expect(screen.getByRole("button", { name: "Open settings" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
  const beta = screen.getByRole("button", { name: /Beta, Working/ });
  fireEvent.click(beta);
  expect(document.activeElement).toBe(screen.getByLabelText("Beta details"));
  fireEvent.click(screen.getByRole("button", { name: "Close panel" }));
  expect(document.activeElement).toBe(beta);
});

it("can reach the waiting cook after closing a tool or from the freezer", async () => {
  vi.stubGlobal("WebSocket", FakeWebSocket);
  clientStore.apply({
    version: 1,
    type: "snapshot",
    mode: "live",
    sourceStatus: "connected",
    agents: [{ ...panelAgent("waiting", "Codex"), state: "blocked" }],
  });
  render(<App />);
  const freezer = screen.getByRole("button", { name: "Freezer" });
  const waiting = () => screen.getByRole("button", { name: /^Codex, Blocked/ });
  await userEvent.click(screen.getByRole("button", { name: "Open settings" }));
  await userEvent.keyboard("{Escape}b");
  expect(document.activeElement).toBe(waiting());
  await userEvent.click(freezer);
  await userEvent.click(screen.getByRole("button", { name: /^Next blocked:/ }));
  expect(freezer.getAttribute("aria-pressed")).toBe("false");
  expect(document.activeElement).toBe(waiting());
  await userEvent.keyboard("{Enter}");
  expect(document.activeElement).toBe(screen.getByLabelText("Codex details"));
  await userEvent.keyboard("b");
  expect(screen.queryByLabelText("Codex details")).toBeNull();
  expect(document.activeElement).toBe(waiting());
  await userEvent.click(screen.getByRole("button", { name: "Open settings" }));
  await userEvent.keyboard("b");
  expect(screen.queryByLabelText("Settings")).toBeNull();
  expect(document.activeElement).toBe(waiting());
});

it("locator keyboard scrolling does not navigate stations and Escape still closes details", () => {
  vi.stubGlobal("WebSocket", FakeWebSocket);
  clientStore.apply({
    version: 1,
    type: "snapshot",
    mode: "live",
    sourceStatus: "connected",
    agents: [{ ...panelAgent("a", "Alpha"), paneId: "pane-long-locator" }],
  });
  render(<App />);
  const station = screen.getByRole("button", { name: /Alpha, Working/ });
  fireEvent.click(station);
  const locator = screen.getByLabelText(/^Pane locator value:/);
  locator.focus();
  sceneFocus.mockClear();
  fireEvent.keyDown(locator, { key: "ArrowRight" });
  expect(document.activeElement).toBe(locator);
  expect(sceneFocus).not.toHaveBeenCalled();
  fireEvent.keyDown(locator, { key: "Escape" });
  expect(screen.queryByLabelText("Alpha details")).toBeNull();
  expect(document.activeElement).toBe(station);
});

it("opening settings clears selection and scene focus without restoring the old station", () => {
  vi.stubGlobal("WebSocket", FakeWebSocket);
  clientStore.apply({
    version: 1,
    type: "snapshot",
    mode: "live",
    sourceStatus: "connected",
    agents: [panelAgent("a", "Alpha")],
  });
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: /Alpha, Working/ }));
  expect(sceneFocus).toHaveBeenLastCalledWith("a");
  fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
  expect(clientStore.snapshot().selectedId).toBeNull();
  expect(sceneFocus).toHaveBeenLastCalledWith(null);
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByLabelText("Alpha details")).toBeNull();
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Open settings" }),
  );
});

it("closing settings without selecting an agent restores its trigger", () => {
  vi.stubGlobal("WebSocket", FakeWebSocket);
  render(<App />);
  const trigger = screen.getByRole("button", { name: "Open settings" });
  fireEvent.click(trigger);
  expect(document.activeElement).toBe(screen.getByLabelText("Settings"));
  fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Open settings" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Open settings" }),
  );
});

it("replaces settings from the renderer fallback selection", async () => {
  vi.stubGlobal("WebSocket", FakeWebSocket);
  sceneFailure.enabled = true;
  clientStore.apply({
    version: 1,
    type: "snapshot",
    mode: "live",
    sourceStatus: "connected",
    agents: [panelAgent("a", "Alpha")],
  });
  render(<App />);
  const fallback = await screen.findByRole("region", {
    name: "Agent status list",
  });
  fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
  const button = within(fallback).getByRole("button");
  fireEvent.click(button);
  expect(screen.queryByLabelText("Settings")).toBeNull();
  expect(document.activeElement).toBe(screen.getByLabelText("Alpha details"));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(document.activeElement).toBe(button);
});

it("requests pane identity and keeps selected details across a fixture move", () => {
  vi.stubGlobal("WebSocket", FakeWebSocket);
  const beforeAgent = beforeMove.agents[0]!,
    afterAgent = afterMove.agents[0]!,
    beforeWorkspace = beforeMove.workspaces[0]!,
    afterWorkspace = afterMove.workspaces[0]!;
  const record: AgentRecord = {
    id: beforeAgent.terminal_id,
    paneId: beforeAgent.pane_id,
    name: beforeAgent.display_agent,
    state: "working",
    progress: null,
    stateEnteredAt: "2026-08-13T12:00:00Z",
    accentIndex: 1,
    model: "codex",
    workspace: beforeWorkspace.label,
    session: { runtimeMs: 1_000, tickets: 0 },
  };
  render(<App />);
  const socket = FakeWebSocket.instances[0]!;
  expect(socket.url).toMatch(/\/ws\?paneId=1$/);
  act(() =>
    socket.onmessage?.({
      data: JSON.stringify({
        version: 1,
        type: "snapshot",
        mode: "live",
        sourceStatus: "connected",
        agents: [record],
      }),
    }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: /example-cook, Working/ }),
  );
  const details = screen.getByLabelText("example-cook details");
  expect(within(details).getByText(beforeWorkspace.label)).toBeTruthy();
  expect(within(details).getByText(beforeAgent.pane_id)).toBeTruthy();
  expect(
    within(details).getByLabelText("Observed in Mise").querySelectorAll("li"),
  ).toHaveLength(1);

  act(() =>
    clientStore.apply({
      version: 1,
      type: "delta",
      mode: "live",
      operation: "upsert",
      agent: { ...record, session: { runtimeMs: 12_000, tickets: 23 } },
    }),
  );
  expect(within(details).getByText("23")).toBeTruthy();

  act(() =>
    socket.onmessage?.({
      data: JSON.stringify({
        version: 1,
        type: "delta",
        mode: "live",
        operation: "upsert",
        agent: {
          ...record,
          id: afterAgent.terminal_id,
          paneId: afterAgent.pane_id,
          session: { ...record.session, runtimeMs: 2_000 },
        },
      }),
    }),
  );
  let movedDetails = screen.getByLabelText("example-cook details");
  expect(within(movedDetails).getByText(beforeWorkspace.label)).toBeTruthy();
  expect(within(movedDetails).getByText(afterAgent.pane_id)).toBeTruthy();
  expect(screen.getByLabelText("Agent state announcements").textContent).toBe(
    `example-cook moved to ${beforeWorkspace.label}, pane ${afterAgent.pane_id}`,
  );

  act(() =>
    socket.onmessage?.({
      data: JSON.stringify({
        version: 1,
        type: "delta",
        mode: "live",
        operation: "upsert",
        agent: {
          ...record,
          id: afterAgent.terminal_id,
          paneId: afterAgent.pane_id,
          workspace: afterWorkspace.label,
          session: { ...record.session, runtimeMs: 2_000 },
        },
      }),
    }),
  );
  movedDetails = screen.getByLabelText("example-cook details");
  expect(within(movedDetails).getByText(afterWorkspace.label)).toBeTruthy();
  expect(within(movedDetails).getByText(afterAgent.pane_id)).toBeTruthy();
  expect(screen.getByLabelText("Agent state announcements").textContent).toBe(
    `example-cook moved to ${afterWorkspace.label}, pane ${afterAgent.pane_id}`,
  );
  expect(
    within(movedDetails)
      .getByLabelText("Observed in Mise")
      .querySelectorAll("li"),
  ).toHaveLength(1);
  expect(clientStore.snapshot().selectedId).toBe(beforeAgent.terminal_id);
});

describe("global keyboard routing", () => {
  it.each(["input", "select", "textarea", "button", "summary", "a"])(
    "leaves shortcuts and arrow keys to %s targets",
    (tag) => {
      const element = document.createElement(tag);
      if (tag === "a") element.setAttribute("href", "#");
      document.body.appendChild(element);
      expect(isInteractiveKeyboardTarget(element)).toBe(true);
      element.remove();
    },
  );
  it("leaves nested button targets and editable content alone", () => {
    const button = document.createElement("button"),
      span = document.createElement("span");
    button.appendChild(span);
    expect(isInteractiveKeyboardTarget(span)).toBe(true);
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    expect(isInteractiveKeyboardTarget(editable)).toBe(true);
  });
  it("allows scene shortcuts from the document body", () =>
    expect(isInteractiveKeyboardTarget(document.body)).toBe(false));
  it("routes Escape globally even when an interactive control owns focus", () => {
    const select = document.createElement("select");
    document.body.appendChild(select);
    const event = new KeyboardEvent("keydown", { key: "Escape" });
    Object.defineProperty(event, "target", { value: select });
    expect(isGlobalEscape(event)).toBe(true);
    expect(isInteractiveKeyboardTarget(event.target)).toBe(true);
    select.remove();
  });
});

describe("semantic station controls", () => {
  const agent: SemanticAgent = {
    id: "a",
    name: "Codex",
    workspace: "Kitchen",
    state: "blocked",
    stateEnteredAt: new Date(Date.now() - 65_000).toISOString(),
    blockedPlacement: { kind: "pass", queueOrdinal: 1, queueTotal: 2 },
  };
  it("names the station once and ticks only its visible fallback row", () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(agent.stateEnteredAt) + 65_000);
    const onSelect = vi.fn();
    const { rerender } = render(
      <SemanticStationControls
        agents={[agent]}
        tooltipAgentId="a"
        onSelect={onSelect}
      />,
    );
    const control = screen.getByRole("button", {
      name: "Codex, Blocked — at the pass, queue 1 of 2, open details",
    });
    expect(control.tabIndex).toBe(0);
    expect(control.getAttribute("aria-describedby")).toBe("station-tooltip-a");
    expect(control.textContent).toBe("Codex");
    fireEvent.click(control);
    expect(onSelect).toHaveBeenCalledWith("a", control);
    rerender(
      <SemanticStationControls
        agents={[{ ...agent, blockedPlacement: undefined }]}
        fallback
        onSelect={onSelect}
      />,
    );
    expect(screen.getByRole("button").textContent).toContain(
      "Blocked — waiting · 1m 5s",
    );
    act(() => vi.advanceTimersByTime(1_000));
    expect(screen.getByRole("button").textContent).toContain("1m 6s");
  });
  it("keeps ended visits to one terminal distinct on the kitchen board", () => {
    const board = [1, 2].map((id) => ({
      id,
      sourceId: "terminal",
      name: "Codex",
      accentIndex: 0,
      endedAt: 1000,
      session: { runtimeMs: id * 1000, tickets: 0 },
      finalState: "working" as const,
    }));
    const select = vi.fn();
    render(
      <SemanticStationControls agents={[]} board={board} onSelect={select} />,
    );
    const nav = within(
      screen.getByRole("navigation", { name: "Agent stations" }),
    );
    for (const { id } of board) {
      const button = nav.getByRole("button", {
        name: new RegExp("^Codex · " + id + " of 2, Ended"),
      });
      expect(button.tabIndex).toBe(id === 1 ? 0 : -1);
      fireEvent.click(button);
      expect(select).toHaveBeenLastCalledWith(id, button);
    }
  });
  it("keeps colliding controls distinct when pane locators are unavailable", () => {
    render(
      <SemanticStationControls
        agents={[
          { ...agent, id: "terminal-one", paneId: undefined },
          { ...agent, id: "terminal-two", paneId: undefined },
        ]}
        onSelect={() => {}}
      />,
    );
    expect(
      screen.getAllByRole("button").map((button) => button.textContent),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Codex · Kitchen · terminal-one"),
        expect.stringContaining("Codex · Kitchen · terminal-two"),
      ]),
    );
  });
  it("exposes keyboard-operable kitchen paging and blocked totals", () => {
    const onPreviousPage = vi.fn(),
      onNextPage = vi.fn();
    render(
      <SemanticStationControls
        agents={[agent]}
        page={{
          totalCount: 30,
          visibleCount: 1,
          capacity: 12,
          pageIndex: 1,
          pageCount: 3,
        }}
        blockedTotal={7}
        blockedVisible={1}
        onPreviousPage={onPreviousPage}
        onNextPage={onNextPage}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByText("Page 2 of 3")).toBeTruthy();
    expect(
      screen.getByText("1 of 30 cooks shown · 6 blocked off-page"),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(onPreviousPage).toHaveBeenCalledOnce();
    expect(onNextPage).toHaveBeenCalledOnce();
  });
  it("uses station and location-neutral blocked fallbacks truthfully", () => {
    const { rerender } = render(
      <SemanticStationControls
        agents={[
          {
            ...agent,
            blockedPlacement: {
              kind: "station",
              queueOrdinal: 2,
              queueTotal: 2,
            },
          },
        ]}
        onSelect={() => {}}
      />,
    );
    expect(
      screen.getByRole("button", {
        name: /Blocked — waiting at station, queue 2 of 2, open details/,
      }),
    ).toBeTruthy();
    rerender(
      <SemanticStationControls
        agents={[{ ...agent, blockedPlacement: undefined }]}
        onSelect={() => {}}
      />,
    );
    expect(
      screen.getByRole("button", { name: /Blocked — waiting, open details/ }),
    ).toBeTruthy();
  });
  it("keeps the accessible label contract explicit for every human state", () => {
    for (const state of Object.keys(humanStateWords) as Array<
      keyof typeof humanStateWords
    >)
      expect(
        semanticStationLabel({
          ...agent,
          state,
          blockedPlacement: undefined,
        }),
      ).toContain(humanStateWords[state]);
  });
  it("includes workspace basenames in same-named station controls", () => {
    render(
      <SemanticStationControls
        agents={[
          { ...agent, id: "one", workspace: "/work/one" },
          { ...agent, id: "two", workspace: "/work/two" },
        ]}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: /Codex · one,/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Codex · two,/ })).toBeTruthy();
  });
});

it("announces dismissal and reveal while removing the cleared station control", () => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeWebSocket);
  clientStore.setSettings({ doneTimeoutMs: 50 });
  const agent: AgentRecord = {
    id: "example",
    name: "Example cook",
    state: "done",
    progress: 1,
    stateEnteredAt: "2026-08-13T12:00:00Z",
    accentIndex: 0,
    model: "codex",
    workspace: "/work",
    session: { runtimeMs: 1_000, tickets: 1 },
  };
  clientStore.apply({
    version: 1,
    type: "snapshot",
    mode: "live",
    sourceStatus: "connected",
    agents: [agent],
  });
  render(<App />);
  const station = screen.getByRole("button", {
    name: /Example cook, Done — plated/,
  });
  fireEvent.click(station);
  act(() => vi.advanceTimersByTime(50));
  expect(clientStore.snapshot().selectedId).toBeNull();
  expect(
    screen.queryByRole("button", { name: /Example cook, Done/ }),
  ).toBeNull();
  expect(screen.getByLabelText("Agent state announcements").textContent).toBe(
    "Example cook cleared from the kitchen",
  );
  const reveal = screen.getByRole("button", { name: "Reveal 1 plated cook" });
  expect(reveal.textContent).toContain("0 of 1 shown");
  fireEvent.click(reveal);
  expect(document.activeElement).toBe(
    screen.getByRole("combobox", { name: "Workspace" }),
  );
  expect(screen.getByLabelText("Agent state announcements").textContent).toBe(
    "1 plated cook revealed",
  );
  expect(
    screen.getByRole("button", { name: /Example cook, Done — plated/ }),
  ).toBeTruthy();
  act(() => {
    clientStore.apply({
      version: 1,
      type: "snapshot",
      mode: "demo",
      sourceStatus: "unavailableSocket",
      agents: [agent],
    });
    vi.advanceTimersByTime(50);
  });
  expect(screen.queryByRole("button", { name: /Reveal .* plated/ })).toBeNull();
});

it("orders valid blocked timestamps oldest-first and cycles every target", () => {
  const blocked = (id: string, stateEnteredAt: string): AgentRecord => ({
      ...attentionFixture.agents[0]!,
      id,
      name: id,
      workspace: "",
      stateKnown: true,
      paneId: undefined,
      agentKind: undefined,
      state: "blocked",
      stateEnteredAt,
    }),
    agents = [
      blocked("z", "2026-08-01T12:00:00Z"),
      blocked("b", "2026-08-01T11:00:00Z"),
      blocked("a", "2026-08-01T11:00:00Z"),
      blocked("B", "2026-08-01T11:00:00Z"),
      blocked("🍲", "2026-08-01T11:00:00Z"),
      blocked("\ue000", "2026-08-01T11:00:00Z"),
      blocked("invalid", "unknown"),
      { ...blocked("hidden", "2026-08-01T10:00:00Z"), stateKnown: false },
    ];
  const store = new AgentStore();
  store.apply({
    version: 1,
    type: "snapshot",
    mode: "live",
    sourceStatus: "connected",
    agents,
  });
  const waiting = store.snapshot().blocked;
  expect(waiting.map(({ id }) => id)).toEqual([
    "B",
    "a",
    "b",
    "\ue000",
    "🍲",
    "z",
    "invalid",
  ]);
  expect(nextBlockedAgent(waiting, null)?.id).toBe("B");
  expect(nextBlockedAgent(waiting, "a")?.id).toBe("b");
  expect(nextBlockedAgent(waiting, "invalid")?.id).toBe("B");
  const corrected = blocked("z", "2026-08-01T10:30:00Z");
  store.apply({
    version: 1,
    type: "snapshot",
    mode: "live",
    sourceStatus: "connected",
    agents: [corrected, ...agents.slice(1)],
  });
  expect(store.snapshot().blocked[0]?.id).toBe("z");
  expect(store.snapshot().oldestBlockedAt).toBe(
    Date.parse(corrected.stateEnteredAt),
  );
});

it("announces empty, decorative vs inspectable, overflow, and latest-50 freezer capacity", () => {
  expect(freezerAnnouncement(0, 0)).toBe("Freezer empty, no ended sessions");
  expect(freezerAnnouncement(1, 1)).toBe(
    "Freezer, 1 decorative spirit, 1 inspectable session",
  );
  expect(freezerAnnouncement(4, 4)).toBe(
    "Freezer, 4 decorative spirits, 4 inspectable sessions",
  );
  expect(freezerAnnouncement(4, 12)).toBe(
    "Freezer, 4 decorative spirits, 12 inspectable sessions, 8 not shown as spirits",
  );
  expect(freezerAnnouncement(4, BOARD_LIMIT)).toBe(
    `Freezer, 4 decorative spirits, ${BOARD_LIMIT} inspectable sessions, ${BOARD_LIMIT - 4} not shown as spirits, latest ${BOARD_LIMIT} retained`,
  );
  expect(freezerAnnouncement(BOARD_LIMIT, BOARD_LIMIT)).toBe(
    `Freezer, ${BOARD_LIMIT} decorative spirits, ${BOARD_LIMIT} inspectable sessions, latest ${BOARD_LIMIT} retained`,
  );
});

it("distinguishes repeated freezer names with ended time or retained ordinal", () => {
  const first = {
      id: 1,
      name: "Codex",
      endedAt: Date.parse("2026-08-13T12:00:00Z"),
    },
    later = {
      id: 2,
      name: "Codex",
      endedAt: Date.parse("2026-08-13T12:05:00Z"),
    },
    sameMinute = {
      id: 3,
      name: "Codex",
      endedAt: first.endedAt,
    },
    unique = { id: 4, name: "Opus", endedAt: first.endedAt };
  expect(freezerNames([first, unique])).toEqual(["Codex", "Opus"]);
  expect(freezerNames([first, later])[0]).toBe(
    `Codex · ${new Date(first.endedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`,
  );
  expect(freezerNames([first, unique, sameMinute])).toEqual([
    "Codex · 1 of 2",
    "Opus",
    "Codex · 2 of 2",
  ]);
});

it("lists ended sessions, restores focus, and clears scene focus on Escape", () => {
  vi.stubGlobal("WebSocket", FakeWebSocket);
  const cook = (
    id: string,
    name: string,
    state: AgentRecord["state"] = "working",
  ): AgentRecord => ({
    id,
    name,
    state,
    progress: state === "ended" ? 1 : null,
    stateEnteredAt: "2026-08-13T12:00:00Z",
    accentIndex: 0,
    model: "codex",
    workspace: "/work",
    session: { runtimeMs: 1_000, tickets: 1 },
  });
  clientStore.apply({
    version: 1,
    type: "snapshot",
    mode: "live",
    sourceStatus: "connected",
    agents: [cook("cook-a", "Alpha"), cook("cook-b", "Beta")],
  });
  clientStore.apply({
    version: 1,
    type: "delta",
    mode: "live",
    operation: "upsert",
    agent: cook("cook-a", "Alpha", "ended"),
  });
  clientStore.apply({
    version: 1,
    type: "delta",
    mode: "live",
    operation: "upsert",
    agent: cook("cook-b", "Beta", "ended"),
  });
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "Freezer" }));
  const nav = screen.getByRole("navigation", { name: "Ended chefs" });
  const buttons = within(nav).getAllByRole("button");
  expect(buttons.map((button) => button.textContent)).toEqual([
    "Beta",
    "Alpha",
  ]);
  expect(buttons.map((button) => button.getAttribute("data-agent-id"))).toEqual(
    ["cook-b", "cook-a"],
  );
  expect(screen.getByLabelText("Agent state announcements").textContent).toBe(
    "Freezer, 0 decorative spirits, 2 inspectable sessions, 2 not shown as spirits",
  );
  fireEvent.click(buttons[0]!);
  expect(buttons[0]!.getAttribute("aria-current")).toBe("true");
  expect(clientStore.snapshot().selectedId).toBe(
    Number(buttons[0]!.getAttribute("data-lifetime-id")),
  );
  expect(screen.getByLabelText("Beta session summary")).toBeTruthy();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByLabelText("Beta session summary")).toBeNull();
  expect(clientStore.snapshot().selectedId).toBeNull();
  expect(
    screen
      .getByRole("button", { name: "Freezer" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  expect(document.activeElement).toBe(buttons[0]);
  act(() => {
    clientStore.apply({
      version: 1,
      type: "delta",
      mode: "live",
      operation: "upsert",
      agent: cook("cook-b", "Replacement Beta"),
    });
  });
  fireEvent.keyDown(window, { key: "Escape" });
  expect(
    screen
      .getByRole("button", { name: "Freezer" })
      .getAttribute("aria-pressed"),
  ).toBe("false");
  expect(screen.queryByRole("navigation", { name: "Ended chefs" })).toBeNull();
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Freezer" }),
  );
  expect(sceneFocus).toHaveBeenLastCalledWith(null);
});

it("restores focus to the freezer trigger when the selected session is evicted", () => {
  vi.stubGlobal("WebSocket", FakeWebSocket);
  const cook = (id: string, state: AgentRecord["state"]): AgentRecord => ({
    id,
    name: id,
    state,
    progress: state === "ended" ? 1 : null,
    stateEnteredAt: "2026-08-13T12:00:00Z",
    accentIndex: 0,
    model: "codex",
    workspace: "/work",
    session: { runtimeMs: 1_000, tickets: 1 },
  });
  for (let index = 0; index < BOARD_LIMIT; index++) {
    clientStore.apply({
      version: 1,
      type: "delta",
      mode: "live",
      operation: "upsert",
      agent: cook(`cook-${index}`, "working"),
    });
    clientStore.apply({
      version: 1,
      type: "delta",
      mode: "live",
      operation: "upsert",
      agent: cook(`cook-${index}`, "ended"),
    });
  }
  render(<App />);
  const freezer = screen.getByRole("button", { name: "Freezer" });
  fireEvent.click(freezer);
  const oldest = within(screen.getByRole("navigation", { name: "Ended chefs" }))
    .getAllByRole("button")
    .at(-1)!;
  fireEvent.click(oldest);
  act(() => {
    clientStore.apply({
      version: 1,
      type: "delta",
      mode: "live",
      operation: "upsert",
      agent: cook("replacement", "working"),
    });
    clientStore.apply({
      version: 1,
      type: "delta",
      mode: "live",
      operation: "upsert",
      agent: cook("replacement", "ended"),
    });
  });
  expect(oldest.isConnected).toBe(false);
  expect(clientStore.snapshot().selectedId).toBeNull();
  expect(document.activeElement).toBe(freezer);
});

it("selects the exact reused board id and shows an empty freezer inspector", () => {
  vi.stubGlobal("WebSocket", FakeWebSocket);
  const pane: AgentRecord = {
    id: "p-1",
    name: "Codex",
    state: "working",
    progress: null,
    stateEnteredAt: "2026-08-13T12:00:00Z",
    accentIndex: 0,
    model: "codex",
    workspace: "/work",
    session: { runtimeMs: 1_000, tickets: 1 },
  };
  render(<App />);
  fireEvent.click(screen.getByRole("button", { name: "Freezer" }));
  expect(screen.getByText("No ended sessions")).toBeTruthy();
  expect(screen.getByLabelText("Agent state announcements").textContent).toBe(
    "Freezer empty, no ended sessions",
  );
  fireEvent.click(screen.getByRole("button", { name: "Freezer" }));
  act(() => {
    clientStore.apply({
      version: 1,
      type: "snapshot",
      mode: "live",
      sourceStatus: "connected",
      agents: [pane],
    });
    clientStore.apply({
      version: 1,
      type: "delta",
      mode: "live",
      operation: "upsert",
      agent: { ...pane, state: "ended" },
    });
    clientStore.apply({
      version: 1,
      type: "delta",
      mode: "live",
      operation: "upsert",
      agent: { ...pane, state: "idle" },
    });
    clientStore.apply({
      version: 1,
      type: "delta",
      mode: "live",
      operation: "upsert",
      agent: {
        ...pane,
        state: "ended",
        session: { runtimeMs: 2_000, tickets: 3 },
      },
    });
  });
  fireEvent.click(screen.getByRole("button", { name: "Freezer" }));
  const buttons = within(
    screen.getByRole("navigation", { name: "Ended chefs" }),
  ).getAllByRole("button");
  expect(buttons.map((button) => button.getAttribute("data-agent-id"))).toEqual(
    ["p-1", "p-1"],
  );
  expect(buttons[1]?.getAttribute("aria-label")).toMatch(
    /^Codex · .+, retained 1 of 2, Ended — 86'd, open details$/,
  );
  fireEvent.click(buttons[0]!);
  expect(buttons[0]!.getAttribute("aria-current")).toBe("true");
  expect(clientStore.snapshot().selectedId).toBe(
    clientStore.snapshot().board.at(-1)?.id,
  );
  expect(screen.getByLabelText("Codex session summary")).toBeTruthy();
  expect(screen.getByText("2s")).toBeTruthy();
});
