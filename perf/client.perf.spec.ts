import { execFileSync } from "node:child_process";
import { basename } from "node:path";
import { expect, type Page } from "@playwright/test";
import { test as base } from "./real-tabs";
import { sceneMetrics, type MotionMetrics } from "../e2e/visual-helpers";

type TestWindow = typeof window & {
  __miseFeed(value: unknown): void;
  __rafCount(): number;
  __miseSceneMetrics(): MotionMetrics;
  __openingStarted: number;
  __openingClosed: number;
};

const agents = Array.from({ length: 12 }, (_, index) => ({
  id: `agent-${index}`,
  name: `agent-${index}`,
  state:
    index === 3
      ? "blocked"
      : index === 4
        ? "done"
        : index % 2
          ? "idle"
          : "working",
  progress: 0.5,
  stateEnteredAt: new Date().toISOString(),
  accentIndex: index % 12,
  model: "codex",
  workspace: `/work/${index}`,
  session: { runtimeMs: 60_000, tickets: index },
}));
const snapshot = {
  version: 1,
  type: "snapshot",
  mode: "demo",
  sourceStatus: "unavailableSocket",
  agents,
};
const hiddenCpuMeasurementMs = 60_000;
async function mockFeed(page: Page) {
  await page.addInitScript((payload) => {
    class FeedSocket {
      static instance: FeedSocket;
      readyState = 0;
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      heartbeat: number | null = null;
      constructor() {
        FeedSocket.instance = this;
        setTimeout(() => {
          this.readyState = 1;
          this.onopen?.();
          this.send(payload);
          this.heartbeat = window.setInterval(
            () => this.send({ version: 1, type: "heartbeat" }),
            1_000,
          );
        }, 20);
      }
      send(value: unknown) {
        this.onmessage?.({ data: JSON.stringify(value) });
      }
      close() {
        this.readyState = 3;
        if (this.heartbeat !== null) clearInterval(this.heartbeat);
      }
    }
    Object.defineProperty(window, "WebSocket", { value: FeedSocket });
    Object.defineProperty(window, "__miseFeed", {
      value: (value: unknown) => FeedSocket.instance.send(value),
    });
  }, snapshot);
}
async function send(page: Page, value: unknown) {
  await page.evaluate(
    (payload) => (window as TestWindow).__miseFeed(payload),
    value,
  );
}
function metric(values: { name: string; value: number }[], name: string) {
  return values.find((item) => item.name === name)?.value ?? 0;
}
const test = base.extend({
  page: async ({ page }, run) => {
    await mockFeed(page);
    await run(page);
  },
});

test("visual demo service at comp viewport", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.clock.install({ time: Date.parse(agents[0]!.stateEnteredAt) });
  await page.goto("/");
  await page.clock.runFor(500);
  await expect(page.getByText("DEMO SERVICE")).toBeVisible();
  await expect(page.locator("canvas")).toBeVisible();
  await expect(page).toHaveScreenshot("demo-service.png", {
    maxDiffPixelRatio: 0.01,
    animations: "disabled",
  });
});
test("PR-1 cold start and stats", async ({ page }) => {
  const start = Date.now();
  await page.goto("/?stats");
  await expect(page.locator("canvas")).toBeVisible();
  await expect(page.getByText("DEMO SERVICE")).toBeVisible();
  const elapsed = Date.now() - start;
  console.log(`PR-1 cold start ${elapsed} ms`);
  expect(elapsed).toBeLessThanOrEqual(1500);
  await expect(page.getByLabel("Performance statistics")).toContainText(
    "draw calls",
  );
});
base(
  "T-5.5/T-9.2 opening handshake times out into disconnected mode",
  async ({ page }) => {
    await page.addInitScript(() => {
      Object.assign(window, { __openingStarted: 0, __openingClosed: 0 });
      class OpeningSocket {
        readyState = 0;
        onopen: (() => void) | null = null;
        onmessage: ((event: { data: string }) => void) | null = null;
        onclose: (() => void) | null = null;
        onerror: (() => void) | null = null;
        constructor() {
          (window as TestWindow).__openingStarted = performance.now();
        }
        close() {
          this.readyState = 3;
          (window as TestWindow).__openingClosed = performance.now();
        }
      }
      Object.defineProperty(window, "WebSocket", { value: OpeningSocket });
    });
    await page.goto("/");
    await expect(page.getByText("Connecting to Mise")).toBeVisible({
      timeout: 500,
    });
    const alert = page.getByRole("alert");
    await expect(alert.getByText("Can’t reach Mise")).toBeVisible({
      timeout: 3_500,
    });
    await expect(alert.getByText("Waiting for the first update")).toBeVisible();
    await expect(alert.getByRole("timer")).toHaveCount(0);
    const timing = await page.evaluate(() => {
        const values = window as TestWindow;
        return {
          started: values.__openingStarted,
          closed: values.__openingClosed,
        };
      }),
      elapsed = timing.closed - timing.started;
    console.log(`T-5.5 opening-handshake disconnect ${elapsed.toFixed(1)} ms`);
    expect(elapsed).toBeGreaterThan(0);
    expect(elapsed).toBeLessThanOrEqual(3_000);
  },
);
test("PR-2 transfer and WebGL graph budgets", async ({ page }) => {
  const scripts = new Set<string>();
  page.on("request", (request) => {
    if (request.resourceType() === "script")
      scripts.add(basename(new URL(request.url()).pathname));
  });
  await page.goto("/");
  await expect(page.locator(".sceneCanvas")).toBeVisible();
  const output = execFileSync(
    process.execPath,
    ["scripts/check-bundle-budget.mjs"],
    { encoding: "utf8" },
  );
  console.log(output.trim());
  const reported = output.match(/[\w.-]+\.js/g);
  expect(scripts.size).toBeGreaterThan(0);
  expect(reported?.sort()).toEqual([...scripts].sort());
});

test("heartbeats and repeated snapshots keep stations, replacement disposes them", async ({
  page,
}) => {
  await page.goto("/?stats");
  await expect(page.locator("canvas")).toBeVisible();
  const idle = {
    ...snapshot,
    agents: agents.map((agent) => ({
      ...agent,
      state: "idle",
      progress: null,
    })),
  };
  await send(page, idle);
  await page.waitForTimeout(1_800);
  const before = (await sceneMetrics(page))!;
  await send(page, { version: 1, type: "heartbeat" });
  await send(page, idle);
  await send(page, idle);
  await page.waitForTimeout(200);
  const unchanged = (await sceneMetrics(page))!;
  expect(unchanged.stationRebuilds).toBe(before.stationRebuilds);
  const replacements = {
    ...idle,
    agents: agents.map((agent, index) => ({
      ...agent,
      id: `replacement-${index}`,
    })),
  };
  await send(page, replacements);
  await page.waitForTimeout(200);
  const replaced = (await sceneMetrics(page))!;
  console.log(
    `Retained stations: heartbeat rebuilds ${unchanged.stationRebuilds - before.stationRebuilds}, replacement disposals ${replaced.stationDisposals - before.stationDisposals}`,
  );
  expect(replaced.stationDisposals - before.stationDisposals).toBe(12);
});
test("PR-3 browser event-to-next-frame scheduling (not source-to-pixel)", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByText("DEMO SERVICE")).toBeVisible();
  const changed = {
    ...agents[0],
    state: "blocked",
    stateEnteredAt: new Date().toISOString(),
  };
  const latency = await page.evaluate(async (payload) => {
    const before = performance.now();
    (window as TestWindow).__miseFeed({
      version: 1,
      type: "delta",
      mode: "demo",
      operation: "upsert",
      agent: payload,
    });
    await new Promise(requestAnimationFrame);
    return performance.now() - before;
  }, changed);
  console.log(
    `PR-3 browser event-to-next-frame ${latency.toFixed(2)} ms; excludes source transport and paint completion`,
  );
  expect(latency).toBeLessThanOrEqual(250);
});
async function countFrames(page: Page) {
  await page.addInitScript(() => {
    const native = requestAnimationFrame.bind(window);
    let frames = 0,
      lastFrame = -1;
    window.requestAnimationFrame = (callback) =>
      native((time) => {
        if (time !== lastFrame) frames++;
        lastFrame = time;
        callback(time);
      });
    Object.defineProperty(window, "__rafCount", { value: () => frames });
  });
}

test("the blocked count fits alongside a second workspace on a narrow phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 480 });
  await page.goto("/?stats");
  await expect(page.locator("canvas")).toBeVisible();
  const workspaces = [
    { id: "one", label: "checkout" },
    { id: "two", label: "other" },
  ];
  await send(page, {
    ...snapshot,
    workspaces,
    agents: Array.from({ length: 60 }, (_, i) => ({
      ...agents[0],
      id: String(i),
      workspaceId: i < 30 ? "one" : "two",
      state: i % 3 ? "working" : "blocked",
    })),
  });
  await page.getByRole("combobox", { name: "Workspace" }).selectOption("one");
  await expect(
    page.getByRole("button", { name: /10 blocked elsewhere/ }),
  ).toBeVisible();
  const count = page.locator(".blockedCount");
  await expect(count).toContainText("Blocked: 10");
  expect(
    await count.evaluate(
      (element) => element.scrollWidth - element.clientWidth,
    ),
  ).toBeLessThanOrEqual(1);
});

test("a long 86 board entry fits beside its time and opens the unabridged session", async ({
  page,
}) => {
  await page.goto("/?stats");
  await expect(page.locator("canvas")).toBeVisible();
  const name = "First section " + "x".repeat(128) + " 🧑‍🍳 Last";
  await send(page, {
    ...snapshot,
    agents: agents.slice(0, 3).map((agent, i) => ({
      ...agent,
      name: i === 0 ? name : agent.name,
      state: "ended",
    })),
  });
  await expect
    .poll(async () => (await sceneMetrics(page))?.endedEntries)
    .toBe(3);
  for (const [width, height] of [
    [1280, 720],
    [640, 480],
    [390, 844],
    [320, 640],
  ] as const) {
    await page.setViewportSize({ width, height });
    await expect
      .poll(async () => {
        const frame = (await sceneMetrics(page))?.board.frame;
        return frame && Math.round(frame.x * 2 + frame.width);
      })
      .toBe(width);
    await expect
      .poll(async () => (await sceneMetrics(page))?.board.rows[0]?.text[0])
      .toMatch(/^FIRST.*\.\.\.$/);
    const { rect } = (await sceneMetrics(page))!.board.rows[0]!;
    await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
    await expect(
      page.getByRole("complementary", { name: name + " session summary" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
  }
  await page.setViewportSize({ width: 320, height: 320 });
  await expect
    .poll(async () => (await sceneMetrics(page))?.board.rows)
    .toHaveLength(0);
  await page.getByRole("button", { name: "Freezer" }).click();
  await expect(
    page.getByRole("navigation", { name: "Ended chefs" }).getByRole("button"),
  ).toHaveCount(3);
});

test("punctuation in agent names and IDs never hides a change", async ({
  page,
}) => {
  await page.goto("/?stats");
  await expect(page.locator("canvas")).toBeVisible();
  const publish = (ids: string[], name: string, workspace: string) =>
    send(page, {
      ...snapshot,
      agents: ids.map((id) => ({ ...agents[0], id, name, workspace })),
    });
  await publish(["a|b", "c"], "PREP:ONE", "TWO");
  await expect
    .poll(async () => (await sceneMetrics(page))?.page.visibleIds)
    .toEqual(["a|b", "c"]);
  await publish(["a", "b|c"], "PREP:ONE", "TWO");
  await expect
    .poll(async () => (await sceneMetrics(page))?.page.visibleIds)
    .toEqual(["a", "b|c"]);
  await publish(["a", "b|c"], "PREP", "ONE:TWO");
  await expect
    .poll(async () => (await sceneMetrics(page))?.stationNameBounds.a?.text)
    .toContain("PREP · ONE:TWO");
});

test("a working cook on the next page does not animate an idle page", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 640 });
  await page.goto("/?stats");
  await expect(page.locator("canvas")).toBeVisible();
  const roster = Array.from({ length: 30 }, (_, index) => ({
    ...agents[0],
    id: String(index),
    state: index === 29 ? "working" : "idle",
  }));
  await send(page, { ...snapshot, agents: roster });
  await expect
    .poll(async () => (await sceneMetrics(page))?.page.totalCount)
    .toBe(30);
  await page.waitForTimeout(1200);
  const first = (await sceneMetrics(page))!;
  expect(first.page.visibleIds).not.toContain("29");
  for (let step = 1; step <= 10; step++) {
    await send(page, {
      type: "delta",
      version: 1,
      mode: "demo",
      operation: "upsert",
      agent: { ...roster[29], progress: step / 10 },
    });
    await page.waitForTimeout(200);
  }
  const frames = (await sceneMetrics(page))!.rafCount - first.rafCount;
  console.log(
    "Idle page with one off-page worker, 2s:",
    frames,
    "animation frames",
  );
  expect(frames).toBeLessThanOrEqual(4);
  for (let i = 1; i < first.page.pageCount; i++)
    await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect
    .poll(async () => (await sceneMetrics(page))?.motion.continuous)
    .toBe(true);
  await expect
    .poll(async () => (await sceneMetrics(page))?.page.visibleIds)
    .toContain("29");
});

test("unknown status never escalates or occupies the pass", async ({
  page,
}) => {
  await page.goto("/?stats");
  await expect(page.locator("canvas")).toBeVisible();
  await send(page, {
    ...snapshot,
    agents: [{ ...agents[0], state: "blocked", stateKnown: false }],
  });
  await expect
    .poll(async () => (await sceneMetrics(page))?.page.totalCount)
    .toBe(1);
  await expect
    .poll(() => sceneMetrics(page))
    .toMatchObject({
      blockedIndicators: 0,
      escalationBlockedAgents: 0,
      blockedPlacements: {},
      stateIndicators: { unknown: 1 },
    });
});

test("visible scene renders only on lifecycle demand", async ({ page }) => {
  await countFrames(page);
  await page.goto("/?stats");
  await expect(page.locator("canvas")).toBeVisible();
  const counts = () =>
      page.evaluate(() => {
        const stats = window as TestWindow;
        const { renderCount, rafCount } = stats.__miseSceneMetrics();
        return {
          renders: renderCount,
          raf: rafCount,
          globalRaf: stats.__rafCount(),
        };
      }),
    measure = async (duration: number) => {
      const before = await counts();
      await page.waitForTimeout(duration);
      const after = await counts();
      return {
        renders: after.renders - before.renders,
        raf: after.raf - before.raf,
        globalRaf: after.globalRaf - before.globalRaf,
      };
    },
    working = { ...agents[0]!, state: "working", progress: 0.5 },
    idle = { ...working, state: "idle", progress: null };
  await send(page, { ...snapshot, agents: [working] });
  await page.waitForTimeout(1_200);
  const workingWindow = await measure(300);
  expect(workingWindow.renders).toBeGreaterThan(0);
  expect(workingWindow.raf).toBe(workingWindow.renders);
  expect((await sceneMetrics(page))!.drawCalls).toBeGreaterThan(0);

  const transitionBefore = await counts();
  await send(page, {
    version: 1,
    type: "delta",
    mode: "demo",
    operation: "upsert",
    agent: idle,
  });
  await expect
    .poll(async () => (await counts()).renders, { timeout: 250 })
    .toBeGreaterThan(transitionBefore.renders);
  const transitionWindow = await measure(300);
  expect(transitionWindow.renders).toBeGreaterThan(0);

  const idleCooks = agents.map((agent) => ({
    ...agent,
    state: "idle",
    progress: null,
  }));
  await send(page, { ...snapshot, agents: idleCooks });
  await page.waitForTimeout(1_200);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const before = await cdp.send("Performance.getMetrics"),
    countsBefore = await counts(),
    startedAt = Date.now();
  await page.waitForTimeout(2_000);
  const after = await cdp.send("Performance.getMetrics"),
    wall = (Date.now() - startedAt) / 1000,
    countsAfter = await counts(),
    cpu =
      ((metric(after.metrics, "TaskDuration") -
        metric(before.metrics, "TaskDuration")) /
        wall) *
      100;
  console.log(
    `Visible idle over 2000 ms — ${cpu.toFixed(3)}% CPU, ${countsAfter.renders - countsBefore.renders} renders, ${countsAfter.raf - countsBefore.raf} scene rAF (${countsAfter.globalRaf - countsBefore.globalRaf} global)`,
  );
  expect(countsAfter.renders - countsBefore.renders).toBeLessThanOrEqual(4);
  expect(countsAfter.raf - countsBefore.raf).toBeLessThanOrEqual(4);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForTimeout(300);
  const reducedIdle = await measure(2_000);
  expect(reducedIdle.renders).toBeLessThanOrEqual(1);
  expect(reducedIdle.raf).toBeLessThanOrEqual(1);
  expect(reducedIdle.globalRaf).toBeLessThanOrEqual(1);

  await page.getByRole("button", { name: /^agent-0, Idle/ }).press("Enter");
  const details = page.getByRole("complementary", { name: "agent-0 details" });
  await expect(details).toBeVisible();
  const nextFrame = () =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
  await nextFrame();
  const settled = await counts();
  await send(page, {
    version: 1,
    type: "delta",
    mode: "demo",
    operation: "upsert",
    agent: { ...idle, session: { runtimeMs: 65000, tickets: 23 } },
  });
  await expect(details.getByText("23", { exact: true })).toBeVisible();
  await send(page, {
    ...snapshot,
    agents: idleCooks.map((agent) => ({
      ...agent,
      session: { runtimeMs: 68000, tickets: 24 },
    })),
  });
  await expect(details.getByText("24", { exact: true })).toBeVisible();
  await nextFrame();
  expect((await counts()).renders).toBe(settled.renders);
  await page.keyboard.press("Escape");

  await send(page, { ...snapshot, agents: [] });
  await page.waitForTimeout(300);
  const empty = await measure(2_000);
  expect(empty.renders).toBeLessThanOrEqual(1);
  expect(empty.raf).toBeLessThanOrEqual(1);
  expect(empty.globalRaf).toBeLessThanOrEqual(1);

  await send(page, {
    ...snapshot,
    agents: [
      {
        ...working,
        state: "blocked",
        stateEnteredAt: new Date().toISOString(),
      },
    ],
  });
  await page.waitForTimeout(200);
  const blockedBefore = await counts();
  await expect
    .poll(async () => (await counts()).renders, { timeout: 1_500 })
    .toBeGreaterThan(blockedBefore.renders);

  await page.emulateMedia({ reducedMotion: "no-preference" });
  await send(page, { ...snapshot, agents: [] });
  await page.waitForTimeout(300);
  const feedBefore = await counts();
  await send(page, {
    version: 1,
    type: "delta",
    mode: "demo",
    operation: "upsert",
    agent: working,
  });
  await expect
    .poll(async () => (await counts()).renders, { timeout: 250 })
    .toBeGreaterThan(feedBefore.renders);
});
base("PR-4 hidden CPU and resume", async ({ tabs, baseURL }) => {
  base.setTimeout(75_000);
  const cover = tabs.pages()[0]!,
    page = await tabs.newPage();
  await mockFeed(page);
  await countFrames(page);
  await page.goto(baseURL!);
  await expect(page.locator("canvas")).toBeVisible();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const visibility = () => page.evaluate(() => document.visibilityState);
  await expect.poll(visibility).toBe("visible");
  await cover.bringToFront();
  await expect.poll(visibility).toBe("hidden");
  const rafBefore = await page.evaluate(() =>
    (window as TestWindow).__rafCount(),
  );
  await page.waitForTimeout(1_000);
  const before = await cdp.send("Performance.getMetrics"),
    start = Date.now();
  await page.waitForTimeout(hiddenCpuMeasurementMs);
  const after = await cdp.send("Performance.getMetrics"),
    wall = (Date.now() - start) / 1000,
    cpu =
      ((metric(after.metrics, "TaskDuration") -
        metric(before.metrics, "TaskDuration")) /
        wall) *
      100,
    rafAfter = await page.evaluate(() => (window as TestWindow).__rafCount());
  expect(await visibility()).toBe("hidden");
  await page.evaluate(() => {
    document.addEventListener(
      "visibilitychange",
      () => {
        performance.mark("resume");
        requestAnimationFrame(() =>
          performance.measure("first-frame", "resume"),
        );
      },
      { once: true },
    );
  });
  await page.bringToFront();
  await expect.poll(visibility).toBe("visible");
  await page.waitForFunction(
    () => performance.getEntriesByName("first-frame").length > 0,
  );
  const resume = await page.evaluate(
    () => performance.getEntriesByName("first-frame")[0]!.duration,
  );
  console.log(
    `PR-4 hidden CPU fixed ${hiddenCpuMeasurementMs} ms window: ${cpu.toFixed(3)}% of one core, hidden rAF ${rafAfter - rafBefore}, resume ${resume.toFixed(1)} ms`,
  );
  expect(rafAfter - rafBefore).toBeLessThanOrEqual(1);
  expect(resume).toBeLessThanOrEqual(100);
  expect(cpu).toBeLessThanOrEqual(0.15);
});
test("PR-6 production coalescer wire rate", async () => {
  const output = execFileSync(
    "cargo",
    [
      "test",
      "-p",
      "herdr-mise-server",
      "--locked",
      "--lib",
      "feed::tests::fifty_hz_updates_reach_every_cook_within_the_wire_budget",
      "--",
      "--exact",
      "--nocapture",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  );
  expect(output).toContain("test result: ok. 1 passed");
  console.log(output.trim());
});
