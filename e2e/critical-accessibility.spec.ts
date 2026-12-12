import { expect, test, type Page } from "@playwright/test";
import fixture from "../server/tests/fixtures/snapshot-herdr-0.8.2-p20.json";
import { startFixtureApp } from "./fixture-app";
import {
  boxesIntersect,
  openExplorer,
  disableWebGL,
  placard,
  sceneMetrics,
} from "./visual-helpers";

test("coalesces the mixed blocked burst and keeps both stations discoverable", async ({
  page,
}) => {
  const source = fixture,
    agents = [
      ["fixture-codex", "Codex", "working"],
      ["fixture-hermes", "Hermes", "working"],
      ["fixture-claude", "Claude", "idle"],
    ].map(([id, name, state], index) => ({
      ...source.agents[0],
      terminal_id: id,
      pane_id: `${id}-pane`,
      display_agent: name,
      agent_status: state,
      state_change_seq: index + 1,
      agent_session: { value: `${id}-session` },
    }));
  await using app = await startFixtureApp({ snapshot: { ...source, agents } });
  await page.goto(app.appUrl);
  await expect(
    page.getByRole("button", { name: /^Codex, Working —/ }),
  ).toBeAttached();
  await expect(
    page.getByRole("button", { name: /^Claude, Idle —/ }),
  ).toBeAttached();

  app.setSnapshot({
    ...source,
    agents: [
      { ...agents[0], agent_status: "blocked", state_change_seq: 4 },
      { ...agents[1], agent_status: "blocked", state_change_seq: 5 },
      { ...agents[2], agent_status: "working", state_change_seq: 6 },
    ],
  });
  const liveRegion = page.getByLabel("Agent state announcements");
  await expect(liveRegion).toHaveAttribute("aria-live", "polite");
  await expect(liveRegion).toHaveAttribute("aria-atomic", "true");
  await expect(liveRegion).toHaveText(
    "2 agents blocked: Codex and Hermes. Use Agent stations to open details.",
    { timeout: 10_000 },
  );

  for (const name of ["Codex", "Hermes"])
    await expect(
      page.getByRole("button", {
        name: new RegExp(`^${name}, Blocked — .*open details$`),
      }),
    ).toBeAttached();
  // Both panes are waiting. Moving on must dismiss the previous card.
  await page.keyboard.press("b");
  await page.keyboard.press("Enter");
  const details = page.getByRole("complementary", { name: /details$/ });
  await expect(details).toBeVisible();
  const first = await details.getAttribute("aria-label");
  await page.keyboard.press("b");
  await expect(details).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(details).toBeFocused();
  await expect(details).not.toHaveAttribute("aria-label", first!);
});

// macOS WebKit uses Option+Tab to include buttons in native tab order.
const tabKey = (browserName: string) =>
  process.platform === "darwin" && browserName === "webkit" ? "Alt+Tab" : "Tab";

// Check browser capability before loading Mise. A broken scene must
// still fail on a machine that can create a WebGL context.
async function requireCanvas({
  page,
  browserName,
}: {
  page: Page;
  browserName: string;
}) {
  if (browserName !== "firefox") return;
  const supported = await page.evaluate(
    () =>
      document
        .createElement("canvas")
        .getContext("webgl", { stencil: true })
        ?.getContextAttributes()?.stencil,
  );
  test.skip(!supported, "This Firefox has no WebGL canvas");
}

test.describe("station navigation", () => {
  const agents = ["Claude", "Codex", "Hermes", "Aider", "Gemini", "Codex"].map(
    (display_agent, i) => ({
      ...fixture.agents[0]!,
      terminal_id: "station-" + i,
      pane_id: "pane-" + (27 + i),
      display_agent,
      agent_status: display_agent === "Codex" ? "blocked" : "working",
    }),
  );
  test.use({ hasTouch: true, reducedMotion: "reduce" });
  test.beforeEach(requireCanvas);
  test("a station tip opens its own pane even over another cook", async ({
    page,
  }) => {
    await using app = await startFixtureApp({
      snapshot: { ...fixture, agents },
    });
    await page.goto(app.appUrl);
    const tip = page.getByRole("tooltip");
    for (const width of [390, 1280]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 720 });
      for (const pane of ["pane-28", "pane-32"]) {
        await page.getByRole("button", { name: /^Next blocked:/ }).click();
        await expect(tip).toContainText(pane);
        const box = (await tip.boundingBox())!;
        const x = box.x + box.width / 2,
          y = box.y + box.height / 2;
        if (width === 390) await page.touchscreen.tap(x, y);
        else {
          await page.mouse.move(x, y, { steps: 18 });
          await expect(tip).toContainText(pane);
          await page.mouse.click(x, y);
        }
        await expect(page.locator(".locatorValue")).toHaveText(pane);
        await page.keyboard.press("Escape");
        await expect(tip).toContainText(pane);
      }
    }
    await page.keyboard.press("Escape");
    await expect(tip).toHaveCount(0);
  });

  test("a hover tip stays with its cook across a shared row edge", async ({
    page,
  }) => {
    await using app = await startFixtureApp({
      snapshot: { ...fixture, agents },
    });
    const tip = page.getByRole("tooltip");
    for (const [width, height] of [
      [390, 844],
      [320, 640],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.goto(app.appUrl + "/?stats");
      const id = agents[3]!.terminal_id;
      await expect
        .poll(async () => (await sceneMetrics(page))?.stationCells[id])
        .toBeTruthy();
      const cell = (await sceneMetrics(page))!.stationCells[id]!;
      const x = cell.x + cell.width / 2;
      await page.mouse.move(x, cell.y + cell.height / 2);
      await expect(tip).toContainText("pane-30");
      await page.mouse.move(x, Math.floor(cell.y));
      await expect(tip).toContainText("pane-30");
      await tip.click();
      await expect(page.locator(".locatorValue")).toHaveText("pane-30");
    }
  });

  test("a stationary pointer follows the cook now at the pass", async ({
    page,
  }) => {
    await using app = await startFixtureApp({
      snapshot: { ...fixture, agents },
    });
    await page.goto(app.appUrl + "/?stats");
    const tip = page.getByRole("tooltip");
    const [first, second] = [agents[1]!, agents[5]!];
    const ticket = async (id: string) =>
      (await sceneMetrics(page))?.blockedPlacements[id]?.ticket;
    await expect.poll(() => ticket(first.terminal_id)).toBeTruthy();
    const slot = (await ticket(first.terminal_id))!;
    await page.mouse.move(slot.x + slot.width / 2, slot.y + slot.height / 2);
    await expect(tip).toContainText(first.pane_id);
    app.setSnapshot({
      ...fixture,
      agents: agents.map((agent) =>
        agent === first
          ? { ...agent, agent_status: "working", state_change_seq: 43 }
          : agent,
      ),
    });
    await expect.poll(() => ticket(second.terminal_id)).toEqual(slot);
    await expect(tip).toContainText(second.pane_id);
    await page.mouse.down();
    await page.mouse.up();
    await expect(page.locator(".locatorValue")).toHaveText(second.pane_id);
  });

  test("an ended cook releases focus to the remaining stations", async ({
    page,
  }) => {
    await using app = await startFixtureApp({
      snapshot: { ...fixture, agents },
    });
    await page.goto(app.appUrl + "/?stats");
    const tip = page.getByRole("tooltip");
    const next = page.getByRole("button", { name: /^Next blocked:/ });
    await next.click();
    await expect(tip).toContainText("pane-28");
    app.setSnapshot({
      ...fixture,
      agents: agents.filter((agent) => agent.pane_id !== "pane-28"),
    });
    await expect(
      page.getByRole("button", { name: /^Codex.*pane-28/ }),
    ).toHaveCount(0);
    await expect(tip).toHaveCount(0);
    const cell = (await sceneMetrics(page))!.stationCells[
      agents[0]!.terminal_id
    ]!;
    await page.mouse.move(cell.x + cell.width / 2, cell.y + cell.height / 2);
    await expect(tip).toContainText("pane-27");
    await tip.click();
    await expect(page.locator(".locatorValue")).toHaveText("pane-27");
  });

  test("Tab leaves the cook for the visible controls in order", async ({
    page,
    browserName,
  }) => {
    await using app = await startFixtureApp({
      snapshot: { ...fixture, agents },
    });
    await page.goto(app.appUrl);
    const next = page.getByRole("button", { name: /^Next blocked:/ });
    await expect(next).toBeEnabled();
    const tab = tabKey(browserName);
    const first = page.getByRole("button", { name: /^Claude, Working/ });
    await page.keyboard.press(tab);
    await expect(first).toBeFocused();
    await expect(page.getByRole("tooltip")).toContainText("Claude");
    await page.keyboard.press("ArrowRight");
    const cook = page.getByRole("button", { name: /^Codex.*pane-28/ });
    await expect(cook).toBeFocused();
    await page.keyboard.press(tab);
    await expect(next).toBeFocused();
    await page.keyboard.press("Shift+" + tab);
    await expect(cook).toBeFocused();
    await expect(page.getByRole("tooltip")).toContainText("pane-28");
    for (const control of [
      next,
      page.getByRole("combobox", { name: "Workspace" }),
      page.getByRole("button", { name: "Freezer" }),
      page.getByLabel("Service recap"),
      page.getByRole("button", { name: "Open settings" }),
    ]) {
      await page.keyboard.press(tab);
      await expect(control).toBeFocused();
      await expect(page.getByRole("tooltip")).toHaveCount(0);
    }
  });
});

test("stale stations cannot be opened behind the disconnected screen", async ({
  page,
}) => {
  await using app = await startFixtureApp({ snapshot: fixture });
  await page.goto(app.appUrl);
  const settings = page.getByRole("button", { name: "Open settings" });
  await settings.click();
  await page.keyboard.press("Escape");
  await expect(settings).toBeFocused();
  await app.stopSource();
  const warning = page.getByRole("alert").filter({ hasText: "DISCONNECTED" });
  await expect(warning).toBeVisible({ timeout: 15_000 });
  await expect(warning).toContainText("last update");
  await expect(settings).not.toBeFocused();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await expect(page.locator(".panel")).toHaveCount(0);
  await app.startSource();
  await expect(warning).toHaveCount(0, { timeout: 15_000 });
  await settings.click();
  await expect(
    page.getByRole("complementary", { name: "Settings" }),
  ).toBeFocused();
});

test("blocked summary agents and settings remain keyboard-accessible at 320 CSS pixels", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  // Reflow-width coverage equivalent to 1280px at 400% zoom; not an AT listening test.
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/?preset=blocked&agents=12&stats");
  await expect(
    page.getByRole("status").filter({ hasText: "DEMO SERVICE" }),
  ).toBeVisible();
  const summary = page.getByRole("region", {
      name: "Observed service summary",
    }),
    summaryBox = (await summary.boundingBox())!;
  await expect(summary).toContainText("Blocked: 12");
  expect(summaryBox.x).toBeGreaterThanOrEqual(0);
  expect(summaryBox.x + summaryBox.width).toBeLessThanOrEqual(320);
  const nextBlocked = page.getByRole("button", { name: /Next blocked:/ });
  await expect(nextBlocked).toBeEnabled();
  await expect(nextBlocked.getByText("Next", { exact: true })).toBeVisible();
  expect(await nextBlocked.getAttribute("aria-live")).toBeNull();
  await nextBlocked.click();
  await expect(page.locator(".stationA11yMirror button:focus")).toHaveAttribute(
    "aria-label",
    /Blocked — .*open details/,
  );
  await page.locator("body").click({ position: { x: 1, y: 1 } });
  await page.keyboard.press("ArrowLeft");
  const station = page.locator(".stationA11yMirror button:focus"),
    selectedAgentId = await station.getAttribute("data-agent-id");
  expect(selectedAgentId).not.toBeNull();
  await page.keyboard.press("Enter");
  const panel = page.getByRole("complementary", { name: /details$/ });
  await expect(panel).toBeVisible();
  const selectedBox = Object.values(
    (await sceneMetrics(page))?.activeFocusBounds ?? {},
  )[0];
  if (selectedBox) {
    const panelBox = (await panel.boundingBox())!;
    expect(
      panelBox.y >= selectedBox.y + selectedBox.height ||
        panelBox.y + panelBox.height <= selectedBox.y,
    ).toBe(true);
  } else {
    await expect(
      page.getByRole("region", { name: "Agent status list" }),
    ).toBeVisible();
  }
  await page.keyboard.press("Escape");
  await expect(
    page.locator(`[data-agent-id="${selectedAgentId}"]`),
  ).toBeFocused();
  const settings = page.getByRole("button", { name: /settings/i }).first();
  await settings.focus();
  await page.keyboard.press("Enter");
  const settingsPanel = page.getByRole("complementary", { name: "Settings" });
  await expect(settingsPanel).toBeVisible();
  const movedSummaryBox = (await summary.boundingBox())!,
    settingsBox = (await settingsPanel.boundingBox())!;
  expect(
    movedSummaryBox.y + movedSummaryBox.height <= settingsBox.y ||
      settingsBox.y + settingsBox.height <= movedSummaryBox.y,
  ).toBe(true);
  expect(settingsBox.y).toBeGreaterThanOrEqual(
    movedSummaryBox.y + movedSummaryBox.height,
  );
  await page.keyboard.press("Escape");
  await expect(settings).toBeFocused();
  const focusNext = async (open: () => Promise<void>) => {
    const name = (await nextBlocked.getAttribute("aria-label"))!.slice(
      "Next blocked: ".length,
    );
    await open();
    await expect(
      page.locator(".stationA11yMirror button:focus"),
    ).toHaveAttribute("aria-label", new RegExp("^" + name + ", Blocked"));
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("complementary", { name: name + " details" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
  };
  await focusNext(() => page.keyboard.press("b"));
  await page.getByRole("button", { name: "Freezer" }).click();
  await focusNext(() => nextBlocked.click());
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.goto("/?preset=ended&agents=50&stats");
  const freezer = page.getByRole("button", { name: "Freezer" });
  const freezerBox = (await freezer.boundingBox())!;
  expect(freezerBox.width).toBeGreaterThanOrEqual(44);
  expect(freezerBox.height).toBeGreaterThanOrEqual(44);
  await freezer.click();
  const ended = page
    .getByRole("navigation", { name: "Ended chefs" })
    .getByRole("button");
  await expect(ended).toHaveCount(50);
  await ended.first().focus();
  await expect(ended.first()).toBeFocused();
  expect(
    await ended
      .first()
      .evaluate((element) => getComputedStyle(element).outlineColor),
  ).toBe("rgb(44, 39, 33)");
  await ended.first().press("Enter");
  await expect(
    page.locator('aside[aria-label$="session summary" i]'),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(ended.first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(freezer).toHaveAttribute("aria-pressed", "false");
  await expect(freezer).toBeFocused();
});

test("preview explorer controls remain operable at 320 by 320 CSS pixels", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 320 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?preset=mixed&agents=6&stats");
  const explorer = page.getByRole("complementary", {
      name: "Preview explorer",
    }),
    summary = explorer.getByRole("button", { name: "Minimize introduction" }),
    restore = explorer.getByRole("button", { name: "Preview controls" });
  await expect(restore).toBeInViewport({ ratio: 1 });
  await restore.press("Enter");
  await expect(explorer.getByText("Herdr Mise")).toBeVisible();
  await expect(explorer.getByRole("combobox", { name: "Scene" })).toBeVisible();
  await expect(explorer.getByRole("combobox", { name: "Cooks" })).toBeVisible();
  const install = explorer.getByRole("link", { name: "Install for Herdr" }),
    replay = explorer.getByRole("button", { name: "Replay demo" });
  await install.focus();
  await expect(install).toBeFocused();
  expect(
    await install.evaluate((element) => getComputedStyle(element).outlineStyle),
  ).not.toBe("none");
  await install.click({ trial: true });
  // Observe native keyboard activation without leaving the isolated playground.
  await install.evaluate((element) => {
    element.addEventListener(
      "click",
      (event) => {
        event.preventDefault();
        element.setAttribute("data-activated", "true");
      },
      { once: true },
    );
  });
  await install.press("Enter");
  await expect(install).toHaveAttribute("data-activated", "true");
  await replay.focus();
  await expect(replay).toBeFocused();
  expect(
    await replay.evaluate((element) => getComputedStyle(element).outlineStyle),
  ).not.toBe("none");
  const url = page.url();
  await Promise.all([page.waitForNavigation(), replay.press("Enter")]);
  expect(page.url()).toBe(url);
  await openExplorer(page);
  await expect
    .poll(async () => (await sceneMetrics(page))?.motion)
    .toMatchObject({ reduced: true, continuous: false });
  for (const control of [install, replay, summary]) {
    await control.scrollIntoViewIfNeeded();
    const target = (await control.boundingBox())!;
    expect(target.width).toBeGreaterThanOrEqual(44);
    expect(target.height).toBeGreaterThanOrEqual(44);
  }
  const pagerNext = page.getByRole("button", { name: "Next", exact: true }),
    summaryBox = (await summary.boundingBox())!;
  if (await pagerNext.count()) {
    const pagerNextBox = (await pagerNext.boundingBox())!;
    expect(
      summaryBox.x < pagerNextBox.x + pagerNextBox.width &&
        summaryBox.x + summaryBox.width > pagerNextBox.x &&
        summaryBox.y < pagerNextBox.y + pagerNextBox.height &&
        summaryBox.y + summaryBox.height > pagerNextBox.y,
    ).toBe(false);
  }
  await summary.focus();
  expect(
    await summary.evaluate((element) => getComputedStyle(element).outlineStyle),
  ).not.toBe("none");
  await page.keyboard.press("Enter");
  await expect(explorer.getByRole("combobox", { name: "Scene" })).toHaveCount(
    0,
  );
  await restore.click();
  const scene = explorer.getByRole("combobox", { name: "Scene" });
  await scene.focus();
  await expect(scene).toBeFocused();
  expect(
    await scene.evaluate((element) => getComputedStyle(element).outlineStyle),
  ).not.toBe("none");
  await page.keyboard.press("b");
  await expect(scene).toHaveValue("blocked");
  const cooks = explorer.getByRole("combobox", { name: "Cooks" });
  await cooks.focus();
  await page.keyboard.press("0");
  await expect(cooks).toHaveValue("0");
  for (const control of await explorer
    .locator("summary, select, button, a")
    .all()) {
    await control.scrollIntoViewIfNeeded();
    const target = (await control.boundingBox())!;
    expect(target.width).toBeGreaterThanOrEqual(44);
    expect(target.height).toBeGreaterThanOrEqual(44);
  }
  // The compact introduction fits without an inner scrollbar.
  expect(
    await explorer.evaluate(
      (element) => element.scrollHeight <= element.clientHeight + 1,
    ),
  ).toBe(true);
  await expect(
    explorer.getByRole("button", { name: "Replay demo" }),
  ).toBeVisible();
  const links = explorer.getByRole("link");
  await expect(links).toHaveCount(2);
  await page.setViewportSize({ width: 1280, height: 720 });
  for (const control of await explorer
    .locator("summary, select, button, a")
    .all()) {
    const controlBox = (await control.boundingBox())!;
    expect(controlBox.width).toBeGreaterThanOrEqual(44);
    expect(controlBox.height).toBeGreaterThanOrEqual(44);
  }
  for (const button of await page.locator(".visualTuiControls button").all())
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.setViewportSize({ width: 640, height: 720 });
  expect((await explorer.boundingBox())!.width).toBeGreaterThanOrEqual(320);
  await page.setViewportSize({ width: 320, height: 320 });
  await openExplorer(page);
  const box = (await explorer.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(320);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(320);
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(explorer.getByRole("combobox", { name: "Scene" })).toHaveCount(
    0,
  );
  await expect(restore).toBeFocused();
  await restore.press("Enter");
  await expect(explorer.getByRole("combobox", { name: "Scene" })).toBeVisible();
  if (await pagerNext.count()) {
    await pagerNext.click();
    await expect(page.getByText(/Page 2 of/)).toBeVisible();
  }
  await page.setViewportSize({ width: 320, height: 640 });
  await page.getByRole("button", { name: "Open settings" }).click();
  await expect(explorer).toHaveCount(0);
  await page.getByRole("button", { name: "Close settings" }).click();
  await expect(explorer).toBeVisible();
  for (const viewport of [
    { width: 320, height: 320 },
    { width: 375, height: 320 },
    { width: 480, height: 340 },
    { width: 639, height: 400 },
    { width: 320, height: 640 },
    { width: 640, height: 720 },
    { width: 1280, height: 720 },
    { width: 1280, height: 800 },
    { width: 1440, height: 900 },
    { width: 1920, height: 1080 },
    { width: 640, height: 480 },
    { width: 375, height: 667 },
  ]) {
    // Resize the open panel. A wider window can also expand it automatically.
    await openExplorer(page);
    await page.setViewportSize(viewport);
    await expect(scene).toBeVisible();
    const introductionBox = (await explorer.locator("p").boundingBox())!,
      surfaceBox = (await explorer.boundingBox())!;
    expect(introductionBox.y).toBeGreaterThanOrEqual(Math.max(0, surfaceBox.y));
    expect(introductionBox.y + introductionBox.height).toBeLessThanOrEqual(
      Math.min(viewport.height, surfaceBox.y + surfaceBox.height),
    );
    for (const action of [install, replay]) {
      await action.scrollIntoViewIfNeeded();
      const target = (await action.boundingBox())!,
        surface = (await explorer.boundingBox())!;
      expect(target.width).toBeGreaterThanOrEqual(44);
      expect(target.height).toBeGreaterThanOrEqual(44);
      expect(target.y).toBeGreaterThanOrEqual(Math.max(0, surface.y));
      expect(target.y + target.height).toBeLessThanOrEqual(
        Math.min(viewport.height, surface.y + surface.height),
      );
      await action.click({ trial: true });
      await action.focus();
      await expect(action).toBeFocused();
    }
    await install.evaluate((element) => {
      element.addEventListener("click", (event) => {
        event.preventDefault();
        element.setAttribute("data-activated", "true");
      });
    });
    await install.press("Enter");
    await expect(install).toHaveAttribute("data-activated", "true");
    const previewUrl = page.url();
    await Promise.all([page.waitForNavigation(), replay.press("Enter")]);
    await openExplorer(page);
    await Promise.all([page.waitForNavigation(), replay.click()]);
    expect(page.url()).toBe(previewUrl);
    await expect
      .poll(async () => (await sceneMetrics(page))?.motion)
      .toMatchObject({ reduced: true, continuous: false });
    await openExplorer(page);
    for (const expanded of [true, false]) {
      if (!expanded) await summary.click();
      expect(
        await page
          .locator(".appShell")
          .evaluate((shell) => shell.scrollHeight - shell.clientHeight),
      ).toBe(0);
      expect(
        await explorer.evaluate((el) => el.scrollHeight - el.clientHeight),
      ).toBeLessThanOrEqual(1);
      const explorerBox = (await explorer.boundingBox())!;
      expect(explorerBox.x).toBeGreaterThanOrEqual(0);
      expect(explorerBox.x + explorerBox.width).toBeLessThanOrEqual(
        viewport.width,
      );
      for (const other of [
        placard(page),
        page.locator(".serviceStrip"),
        page.getByRole("button", { name: "Open settings" }),
        page.getByRole("button", { name: "Freezer" }),
        page.locator(".kitchenPager"),
        page.locator(".visualTuiFigure"),
      ]) {
        if (await other.isVisible())
          expect(
            boxesIntersect(explorerBox, (await other.boundingBox())!),
            `${viewport.width}×${viewport.height}: ${await other.getAttribute("class")}`,
          ).toBe(false);
      }
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    }
    await restore.click();
    await expect(summary).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(restore).toBeFocused();
    if (await pagerNext.count()) {
      await pagerNext.click();
      await expect(page.getByText(/Page 2 of/)).toBeVisible();
    }
  }
  await page.setViewportSize({ width: 320, height: 640 });
  await page.locator("body").click({ position: { x: 1, y: 1 } });
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("complementary", { name: /(?:details|session summary)$/ }),
  ).toBeVisible();
  await expect(explorer).toHaveCount(0);
  await page.getByRole("button", { name: "Close panel" }).click();
  await expect(explorer).toBeVisible();
});

test("renderer failure keeps a visible operable agent list", async ({
  page,
  browserName,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(disableWebGL);
  await page.goto("/?preset=blocked&agents=1");
  const fallback = page.getByRole("region", { name: "Agent status list" });
  await expect(fallback).toBeVisible();
  await expect(page.locator(".sceneCanvas")).toHaveCount(0);
  await expect(fallback.getByRole("alert")).toContainText(
    "graphics could not start",
  );
  const next = page.getByRole("button", { name: /Next blocked:/ }),
    cook = fallback.getByRole("button");
  await next.click();
  await expect(cook).toBeFocused();
  await page.keyboard.press(tabKey(browserName));
  await expect(next).toBeFocused();
  await page.keyboard.press("Shift+" + tabKey(browserName));
  await expect(cook).toBeFocused();
  await cook.click();
  await expect(
    page.getByRole("complementary", { name: /details$/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Close panel" }).click();
  await expect(cook).toBeFocused();
  await page.getByRole("button", { name: "Freezer" }).click();
  await expect(fallback).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("workspace scope reveals blocked agents by keyboard at 320 CSS pixels", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/?preset=mixed&agents=2");
  const selector = page.getByRole("combobox", { name: "Workspace" });
  await expect(selector).toHaveValue("");
  await selector.selectOption("visual-workspace-1");
  const showAll = page.getByRole("button", {
    name: "1 blocked elsewhere — Show all",
  });
  await expect(showAll).toBeVisible();
  const showAllBox = await showAll.boundingBox();
  expect(showAllBox).not.toBeNull();
  if (
    !(await page.getByRole("region", { name: "Agent status list" }).isVisible())
  ) {
    const placardBox = await page.locator(".demoPlacard").boundingBox();
    expect(placardBox).not.toBeNull();
    expect(showAllBox!.y + showAllBox!.height).toBeLessThanOrEqual(
      placardBox!.y,
    );
  }
  await showAll.focus();
  await page.keyboard.press("Enter");
  await expect(selector).toBeFocused();
  await selector.selectOption("visual-workspace-1");
  await selector.focus();
  await page.keyboard.press("Tab");
  await expect(showAll).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(selector).toBeFocused();
  await expect(selector).toHaveValue("");
  await expect(
    page.getByRole("button", { name: /Claude, Blocked — .*open details/ }),
  ).toBeAttached();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});

test.describe("fixture panel replacement", () => {
  test("fixture canvas selection replaces settings with focused agent details", async ({
    page,
    browserName,
  }) => {
    await requireCanvas({ page, browserName });
    await using app = await startFixtureApp({ snapshot: fixture });
    await page.goto(`${app.appUrl}/?stats`);
    const station = page.getByRole("button", {
      name: /^example-cook, Working/,
    });
    await expect(station).toBeAttached();
    await expect
      .poll(
        async () =>
          (await sceneMetrics(page))?.stationCells[
            fixture.agents[0]!.terminal_id
          ],
      )
      .toBeTruthy();
    const box = (await sceneMetrics(page))!.stationCells[
      fixture.agents[0]!.terminal_id
    ]!;
    const selectOnCanvas = async () => {
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    };
    await selectOnCanvas();
    const details = page.getByRole("complementary", {
      name: "example-cook details",
    });
    await expect(details).toBeFocused();
    await page.getByRole("button", { name: "Open settings" }).click();
    await expect(
      page.getByRole("complementary", { name: "Settings" }),
    ).toBeFocused();
    await selectOnCanvas();
    await expect(details).toBeFocused();
    await expect(page.locator("aside.panel")).toHaveCount(1);
    await expect(
      page.getByRole("complementary", { name: "Settings" }),
    ).toHaveCount(0);
    await expect(page.locator(".canvasHost.dimmed")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(station).toBeFocused();
    await expect(details).toHaveCount(0);
  });

  test("Freezer and Settings share sizing, spacing and keyboard focus treatment", async ({
    page,
    browserName,
  }) => {
    await using app = await startFixtureApp({ snapshot: fixture });
    await page.goto(app.appUrl);
    await expect(
      page.getByRole("button", { name: /^example-cook, Working/ }),
    ).toBeAttached();
    const freezer = page.getByRole("button", { name: "Freezer" }),
      settings = page.getByRole("button", { name: "Open settings" }),
      recap = page.getByLabel("Service recap"),
      tab = tabKey(browserName);
    const focusStyle = async (button: typeof freezer) => {
      await expect(button).toBeFocused();
      return button.evaluate((element) => {
        const css = getComputedStyle(element);
        return {
          outline: css.outlineStyle,
          outlineColor: css.outlineColor,
          padding: css.padding,
          borderWidth: css.borderWidth,
          borderColor: css.borderColor,
          font: css.fontFamily,
          fontSize: css.fontSize,
        };
      });
    };
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      for (const [width, height] of [
        [1440, 900],
        [1280, 900],
        [1280, 720],
        [720, 900],
        [720, 720],
        [390, 900],
        [390, 844],
        [320, 900],
        [320, 640],
      ] as const) {
        await page.setViewportSize({ width, height });
        const a = (await freezer.boundingBox())!,
          b = (await settings.boundingBox())!;
        expect(Math.min(a.width, b.width, a.height)).toBeGreaterThanOrEqual(44);
        expect(a.height).toBe(b.height);
        expect(Math.abs(a.y - b.y) < 1 || Math.abs(a.y - b.y) >= a.height).toBe(
          true,
        );
        expect(boxesIntersect(a, b)).toBe(false);
        await recap.focus();
        await page.keyboard.press("Shift+" + tab);
        const style = await focusStyle(freezer);
        expect(style.outline).not.toBe("none");
        await page.keyboard.press(tab);
        await expect(recap).toBeFocused();
        await page.keyboard.press(tab);
        expect(await focusStyle(settings)).toEqual(style);
        await expect(freezer).toHaveAttribute("aria-pressed", "false");
      }
    }
    await freezer.click();
    await expect(freezer).toHaveAttribute("aria-pressed", "true");
    await freezer.click();
    await expect(freezer).toHaveAttribute("aria-pressed", "false");
    await settings.click();
    await expect(
      page.getByRole("complementary", { name: "Settings" }),
    ).toBeFocused();
  });

  test("fixture pane locator stays inline with an accessible copy control at supported widths", async ({
    page,
  }) => {
    await using app = await startFixtureApp({ snapshot: fixture });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            (
              window as typeof window & { copiedLocator?: string }
            ).copiedLocator = text;
          },
        },
      });
    });
    await page.goto(app.appUrl);
    const station = page.getByRole("button", {
      name: /^example-cook, Working/,
    });
    await expect(station).toBeAttached();
    await station.focus();
    await page.keyboard.press("Enter");
    const value = page.locator(".locatorValue"),
      copy = page.getByRole("button", { name: "Copy locator" });
    await expect(value).toHaveText(fixture.agents[0]!.pane_id);
    await expect(copy).toHaveText("Copy");
    for (const size of [
      { width: 1440, height: 900 },
      { width: 1280, height: 720 },
      { width: 720, height: 720 },
      { width: 390, height: 844 },
      { width: 320, height: 640 },
      { width: 320, height: 320 },
    ]) {
      await page.setViewportSize(size);
      await expect(copy).toBeInViewport({ ratio: 1 });
      const layout = async () =>
        page.locator(".locatorFact").evaluate((row) => {
          const label = row.firstElementChild!,
            text = row.querySelector(".locatorValue")!,
            button = row.querySelector("button")!;
          const a = label.getBoundingClientRect(),
            b = text.getBoundingClientRect(),
            c = button.getBoundingClientRect();
          return {
            label: a.toJSON(),
            text: b.toJSON(),
            button: c.toJSON(),
            scrollWidth: text.scrollWidth,
            clientWidth: text.clientWidth,
            scrollHeight: text.scrollHeight,
            clientHeight: text.clientHeight,
            documentWidth: document.documentElement.scrollWidth,
          };
        });
      const ordinary = await layout();
      expect(ordinary.button.width).toBeGreaterThanOrEqual(44);
      expect(ordinary.button.height).toBeGreaterThanOrEqual(44);
      expect(ordinary.label.right).toBeLessThanOrEqual(ordinary.text.left);
      expect(ordinary.text.right).toBeLessThanOrEqual(ordinary.button.left);
      expect(ordinary.text.top).toBeLessThanOrEqual(ordinary.button.bottom);
      expect(ordinary.scrollHeight).toBe(ordinary.clientHeight);
      expect(ordinary.documentWidth).toBeLessThanOrEqual(size.width);
      await copy.focus();
      await page.keyboard.press("Enter");
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (window as typeof window & { copiedLocator?: string })
                .copiedLocator,
          ),
        )
        .toBe(fixture.agents[0]!.pane_id);
      await expect(copy).toHaveText("Copied");
      expect((await layout()).button).toEqual(ordinary.button);
    }
    // Long-locator variation: extend the fixture's exact pane ID without changing identity.
    const longLocator = `${fixture.agents[0]!.pane_id}-${"extended".repeat(30)}`;
    app.setSnapshot({
      ...fixture,
      agents: [{ ...fixture.agents[0], pane_id: longLocator }],
    });
    await expect(value).toHaveText(longLocator);
    for (const size of [
      { width: 320, height: 640 },
      { width: 390, height: 844 },
      { width: 720, height: 720 },
      { width: 1280, height: 720 },
      { width: 1440, height: 900 },
    ]) {
      await page.setViewportSize(size);
      const long = await value.evaluate((element) => {
        element.scrollLeft = element.scrollWidth;
        const text = element.getBoundingClientRect(),
          button = element.nextElementSibling!.getBoundingClientRect();
        return {
          end: element.scrollLeft + element.clientWidth,
          full: element.scrollWidth,
          height: element.clientHeight,
          scrollHeight: element.scrollHeight,
          textRight: text.right,
          buttonLeft: button.left,
          buttonWidth: button.width,
          documentWidth: document.documentElement.scrollWidth,
        };
      });
      expect(long.full).toBeGreaterThan(long.height + 44);
      expect(long.end).toBeGreaterThanOrEqual(long.full - 1);
      expect(long.scrollHeight).toBe(long.height);
      expect(long.textRight).toBeLessThanOrEqual(long.buttonLeft);
      expect(long.buttonWidth).toBeGreaterThanOrEqual(44);
      expect(long.documentWidth).toBeLessThanOrEqual(size.width);
    }
    await copy.click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (window as typeof window & { copiedLocator?: string })
              .copiedLocator,
        ),
      )
      .toBe(longLocator);
    await expect(page.locator(".copyStatus")).toContainText("Locator copied");
  });

  test("fixture fallback leaves the pane locator copy control clickable", async ({
    page,
  }) => {
    await using app = await startFixtureApp({ snapshot: fixture });
    await page.addInitScript(disableWebGL);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text: string) => {
            (
              window as typeof window & { copiedLocator?: string }
            ).copiedLocator = text;
          },
        },
      });
    });
    const first = fixture.agents[0]!;
    app.setSnapshot({
      ...fixture,
      agents: Array.from({ length: 12 }, (_, index) => ({
        ...first,
        terminal_id: first.terminal_id + index,
        pane_id: index ? "pane-" + index : first.pane_id,
        agent_status: "blocked",
        agent_session: { value: first.agent_session.value + index },
      })),
    });
    await page.setViewportSize({ width: 320, height: 320 });
    await page.goto(app.appUrl);
    const fallback = page.getByRole("region", { name: "Agent status list" }),
      rows = fallback.getByRole("button");
    await expect(rows).toHaveCount(12);
    await expect(
      page.getByRole("button", { name: /example-cook.*Blocked/ }),
    ).toHaveCount(12);
    expect(new Set(await rows.allTextContents()).size).toBe(12);
    await expect(rows.filter({ hasText: /\d+(?:h|m|s)/ })).toHaveCount(12);
    const target = rows.filter({ hasText: first.pane_id });
    await expect(target).toBeInViewport();
    await target.click();
    for (const [width, height] of [
      [320, 320],
      [320, 900],
      [1440, 900],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.getByRole("button", { name: "Copy locator" }).click();
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (window as typeof window & { copiedLocator?: string })
                .copiedLocator,
          ),
        )
        .toBe(fixture.agents[0]!.pane_id);
    }
  });
});
