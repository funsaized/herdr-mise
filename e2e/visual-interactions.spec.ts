import { test, expect } from "@playwright/test";
import { stationNameSize, computeLayout } from "../client/src/scene/layout";
import { visualOrigin } from "./visual-origin";
import {
  watchErrors,
  expectPreviewAssets,
  openExplorer,
  sceneMetrics,
  placard,
  boxesIntersect,
  cycleSceneFocus,
  assertResponsiveScene,
} from "./visual-helpers";

test("uses the pixel font for the first station measurements even when it loads late", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("**/fonts/silkscreen-400.ttf", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 350));
    await route.continue();
  });
  await page.goto("/?preset=blocked&agents=6&stats");
  await expect
    .poll(
      async () =>
        Object.keys((await sceneMetrics(page))?.stationNameBounds ?? {}).length,
    )
    .toBe(6);
  const labels = Object.values((await sceneMetrics(page))!.stationNameBounds);
  const layout = computeLayout(
    1280,
    720,
    labels.map((label) => label.text),
  );
  const measured = await page.evaluate(
    async ({ labels, size }) => {
      const canvas = document.createElement("canvas").getContext("2d")!;
      canvas.font = `${size}px Silkscreen, monospace`;
      await document.fonts.load(canvas.font);
      return labels.map((label) => canvas.measureText(label.text).width);
    },
    { labels, size: stationNameSize(layout.unit * layout.stations[0]!.scale) },
  );
  labels.forEach((label, i) =>
    expect(label.width).toBeCloseTo(measured[i]!, 0),
  );
});

test("reduced motion is static before blocked-scene startup in light and dinner themes", async ({
  page,
}) => {
  const errors = watchErrors(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const theme of ["light", "dinner"]) {
    await page.goto(`/?preset=blocked&agents=1&theme=${theme}&stats`);
    await expect(placard(page)).toBeVisible();
    await expect(
      page.getByRole("button", {
        name: /mise-01, Blocked — at the pass.*open details/,
      }),
    ).toHaveCount(1);
    await expect
      .poll(async () => sceneMetrics(page))
      .toMatchObject({
        motion: {
          reduced: true,
          activeParticles: 0,
          activeTransitions: 0,
          activeBusserSweeps: 0,
          continuous: false,
        },
        blockedIndicators: 1,
      });
  }
  expect(errors).toEqual([]);
});

test("atmosphere switches off room extras without changing blocked truth", async ({
  page,
}) => {
  const errors = watchErrors(page),
    passTreatments: number[] = [];
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const theme of ["light", "dinner"]) {
    await page.goto(`/?preset=blocked&agents=1&theme=${theme}&stats`);
    await expect(placard(page)).toBeVisible();
    await expect
      .poll(async () => sceneMetrics(page))
      .toMatchObject({
        atmosphere: { shelf: 2 },
        blockedIndicators: 1,
        board: { headers: ["COOK", "MISE TIME"] },
      });
    const initial = await sceneMetrics(page);
    expect(initial?.atmosphere.window).toBeGreaterThan(0);
    expect(initial?.atmosphere.pass).toBeGreaterThan(0);
    passTreatments.push(initial!.atmosphere.pass);

    await page.getByRole("button", { name: "Open settings" }).click();
    await page.getByRole("switch", { name: "Atmosphere" }).click();
    await expect
      .poll(async () => sceneMetrics(page))
      .toMatchObject({
        atmosphere: {
          window: 0,
          shelf: 0,
          pass: 0,
          workingContact: 0,
          freezerAccents: 0,
        },
        blockedIndicators: 1,
        board: { headers: ["COOK", "MISE TIME"] },
        motion: {
          reduced: true,
          activeParticles: 0,
          activeTransitions: 0,
          activeBusserSweeps: 0,
          continuous: false,
        },
      });
  }
  expect(passTreatments[1]).toBeGreaterThan(passTreatments[0]!);
  expect(errors).toEqual([]);
});

test("runtime preference changes preserve mixed lifecycle truth in both directions", async ({
  page,
}) => {
  const errors = watchErrors(page),
    hero = (state: string) =>
      page.getByRole("button", { name: `Codex, ${state}, open details` });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?preset=mixed&agents=7&stats");
  await expect(hero("Working — on the fire")).toHaveCount(1);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect
    .poll(async () => sceneMetrics(page))
    .toMatchObject({
      motion: { reduced: false, continuous: true, preferenceChanges: 1 },
    });
  await expect(
    page.getByRole("button", { name: /Codex, Blocked — at the pass/ }),
  ).toHaveCount(1, {
    timeout: 8_000,
  });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect
    .poll(async () => sceneMetrics(page))
    .toMatchObject({
      motion: {
        reduced: true,
        activeParticles: 0,
        activeTransitions: 0,
        activeBusserSweeps: 0,
        continuous: false,
        preferenceChanges: 2,
      },
    });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const indicators = (
            window as typeof window & {
              __miseSceneMetrics?: () => { blockedIndicators: number };
            }
          ).__miseSceneMetrics?.().blockedIndicators,
          controls = document.querySelectorAll(
            '.stationA11yMirror button[aria-label*="Blocked —"]',
          ).length;
        return controls > 0 && indicators === controls;
      }),
    )
    .toBe(true);
  await expect(hero("Working — on the fire")).toHaveCount(1, {
    timeout: 5_000,
  });
  await expect(hero("Done — plated")).toHaveCount(1, { timeout: 5_000 });
  await expect(hero("Working — on the fire")).toHaveCount(1, {
    timeout: 5_000,
  });
  const stations = page.getByRole("navigation", { name: "Agent stations" });
  await expect(
    stations.getByRole("button", { name: /OpenClaw, Ended/ }),
  ).toBeAttached({ timeout: 5_000 });
  await expect(
    stations.getByRole("button", { name: /Gemini, Ended/ }),
  ).toBeAttached();
  const freezer = page.getByRole("button", { name: "Freezer" });
  await freezer.click();
  await expect(freezer).toHaveAttribute("aria-pressed", "true");
  await expect
    .poll(async () => sceneMetrics(page))
    .toMatchObject({ view: "freezer", endedEntries: 2, visibleSpirits: 2 });
  expect(errors).toEqual([]);
});

test("reduced motion startup preserves idle working blocked waiting and ended state indicators", async ({
  page,
}) => {
  const errors = watchErrors(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const [preset, label] of [
    ["idle", "Idle — prepping"],
    ["working", "Working — on the fire"],
    ["blocked", "Blocked — at the pass"],
  ] as const) {
    await page.goto(`/?preset=${preset}&agents=1&stats`);
    await expect(
      page.getByRole("button", {
        name: new RegExp(`mise-01, ${label}.*open details`),
      }),
    ).toHaveCount(1);
    await expect
      .poll(async () => sceneMetrics(page))
      .toMatchObject({
        motion: { reduced: true, activeParticles: 0, continuous: false },
        stateIndicators: { [preset]: 1 },
        endedEntries: 0,
      });
    if (preset === "working") {
      const visuals = (await sceneMetrics(page))?.stationVisuals;
      await page.waitForTimeout(300);
      expect((await sceneMetrics(page))?.stationVisuals).toEqual(visuals);
    }
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/?preset=ended&agents=1&stats");
  await expect(placard(page)).toBeVisible();
  await expect
    .poll(async () => sceneMetrics(page))
    .toMatchObject({
      motion: { reduced: true, continuous: false },
      endedEntries: 1,
    });
  await page.mouse.click((1280 - 368) / 2 + 3 * 4 + 16, (4 + 12) * 4 + 4);
  await expect(
    page.getByRole("complementary", { name: "mise-01 session summary" }),
  ).toContainText("86'D — SESSION ENDED");
  expect(errors).toEqual([]);
});

test("native freezer control renders only visible board spirits and preserves Escape order", async ({
  page,
}) => {
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/?preset=ended&agents=12&stats");
  const freezer = page.getByRole("button", { name: "Freezer" });
  await expect(freezer).toHaveAttribute("aria-pressed", "false");
  await page.mouse.click((1280 - 368) / 2 + 3 * 4 + 16, (4 + 12) * 4 + 4);
  await expect(
    page.locator('aside[aria-label$="session summary"]'),
  ).toBeVisible();
  await freezer.click();
  await expect(
    page.locator('aside[aria-label$="session summary"]'),
  ).toHaveCount(0);
  await expect(freezer).toHaveAttribute("aria-pressed", "true");
  await expect
    .poll(async () => sceneMetrics(page))
    .toMatchObject({ view: "freezer", endedEntries: 12, visibleSpirits: 12 });
  await expect(
    page.getByRole("navigation", { name: "Ended chefs" }),
  ).toBeAttached();
  await expect(
    page.getByRole("navigation", { name: "Ended chefs" }).getByRole("button"),
  ).toHaveCount(12);
  await expect(page.getByLabel("Agent state announcements")).toHaveText(
    "Freezer, 12 decorative spirits, 12 inspectable sessions",
  );
  const newest = page
    .getByRole("navigation", { name: "Ended chefs" })
    .getByRole("button")
    .first();
  await newest.focus();
  await newest.press("Enter");
  await expect(
    page.locator('aside[aria-label$="session summary"]'),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    page.locator('aside[aria-label$="session summary"]'),
  ).toHaveCount(0);
  await expect(freezer).toHaveAttribute("aria-pressed", "true");
  await expect(newest).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(freezer).toHaveAttribute("aria-pressed", "false");
  await expect
    .poll(async () => sceneMetrics(page))
    .toMatchObject({ view: "kitchen" });
  expect(errors).toEqual([]);
});

test("responsive mixed scenes keep station text focus and mobile chrome bounded", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const errors = watchErrors(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const viewport of [
    { width: 320, height: 640 },
    { width: 390, height: 844 },
    { width: 720, height: 720 },
    { width: 1280, height: 720 },
    { width: 1440, height: 900 },
  ])
    for (const count of [1, 6, 12]) {
      await page.setViewportSize(viewport);
      await page.goto(`/?preset=mixed&agents=${count}&stats`);
      await assertResponsiveScene(page, count, true);
    }
  expect(errors).toEqual([]);
});

test("responsive mixed focus follows live stations onto the 86 board", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?preset=mixed&agents=6&stats");
  await expect
    .poll(
      async () => {
        const metrics = await sceneMetrics(page);
        return [
          Object.keys(metrics?.stationCells ?? {}).length,
          metrics?.endedEntries,
        ];
      },
      { timeout: 20_000 },
    )
    .toEqual([4, 2]);

  for (let pass = 0; pass < 2; pass++) {
    const focused = await cycleSceneFocus(page, 6),
      metrics = (await sceneMetrics(page))!;
    expect([...focused.stationIds].sort()).toEqual(
      Object.keys(metrics.stationCells).sort(),
    );
    expect([...focused.boardIds].sort()).toEqual(
      metrics.board.rows.map(({ id }) => id).sort(),
    );
  }
});

test("idle cooks expose all five stable decorative poses without continuous motion", async ({
  page,
}) => {
  await page.goto("/?preset=idle&agents=6&stats");
  await expect(placard(page)).toBeVisible();
  const readPoses = () =>
    page.evaluate(() => {
      const metrics = (
        window as typeof window & {
          __miseSceneMetrics?: () => { idlePoses: Record<string, string> };
        }
      ).__miseSceneMetrics?.();
      return metrics?.idlePoses ?? {};
    });
  await expect.poll(async () => Object.keys(await readPoses()).length).toBe(6);
  const first = await readPoses();
  expect(new Set(Object.values(first))).toEqual(
    new Set([
      "coffeeBreak",
      "lean",
      "sleep",
      "toqueAdjust",
      "ticketRailGlance",
    ]),
  );
  await expect
    .poll(async () => (await sceneMetrics(page))?.motion.continuous)
    .toBe(false);
  await page.waitForTimeout(500);
  expect(await readPoses()).toEqual(first);
});

test("working cooks drive continuous scene motion", async ({ page }) => {
  await page.goto("/?preset=working&agents=1&stats");
  await expect(placard(page)).toBeVisible();
  await expect
    .poll(async () => (await sceneMetrics(page))?.motion.continuous)
    .toBe(true);
});

test("playground introduction exposes install and replay without expanding the explorer", async ({
  page,
}) => {
  const sockets: string[] = [],
    escapedRequests: string[] = [];
  page.on("websocket", (socket) => sockets.push(socket.url()));
  page.on("request", (request) => {
    if (new URL(request.url()).origin !== visualOrigin)
      escapedRequests.push(request.url());
  });
  await page.goto("/?preset=mixed&agents=6&theme=dinner&campaign=keep&stats");
  const explorer = page.getByRole("complementary", {
      name: "Preview explorer",
    }),
    install = explorer.getByRole("link", { name: "Install for Herdr" }),
    replay = explorer.getByRole("button", { name: "Replay demo" });
  await expect(explorer.getByText("Herdr Mise")).toBeVisible();
  await expect(explorer.locator("p")).toContainText(
    "shows your local AI coding agents in a read-only kitchen.",
  );
  await expect(install).toBeVisible();
  await expect(install).toHaveAttribute(
    "href",
    "https://github.com/funsaized/herdr-mise#quick-start",
  );
  await install.click({ trial: true });
  await expect(replay).toBeVisible();
  // The playground controls are in plain sight, not behind a collapsed details.
  await expect(explorer.locator("details")).toHaveCount(0);
  for (const name of ["Scene", "Cooks"])
    await expect(explorer.getByRole("combobox", { name })).toBeVisible();
  // The introduction can be minimized and restored without losing the install.
  await explorer.getByRole("button", { name: "Minimize introduction" }).click();
  await expect(explorer).toHaveAttribute("data-minimized", "true");
  await explorer.getByRole("button", { name: "Preview controls" }).click();
  await expect(explorer).not.toHaveAttribute("data-minimized", "true");
  // Wherever it fits beside the kitchen, the introduction is sized to its
  // content: no inner scrollbar, no page scroll, and clear of the 86 board,
  // the pass, stations and bells.
  for (const viewport of [
    { width: 2000, height: 1000 },
    { width: 1440, height: 900 },
    { width: 1280, height: 800 },
    { width: 1200, height: 640 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto("/?preset=blocked&agents=6&stats");
    await expect
      .poll(
        async () =>
          Object.keys((await sceneMetrics(page))?.stationCells ?? {}).length,
      )
      .toBeGreaterThan(0);
    expect(
      await explorer.evaluate((element) => {
        const shell = document.querySelector(".appShell")!;
        return {
          inner: element.scrollHeight > element.clientHeight + 1,
          page:
            shell.scrollHeight > shell.clientHeight + 1 ||
            document.documentElement.scrollHeight > innerHeight,
        };
      }),
      `${viewport.width}×${viewport.height}: introduction must fit`,
    ).toEqual({ inner: false, page: false });
    const surface = (await explorer.boundingBox())!,
      canvas = (await page.locator(".canvasHost").boundingBox())!,
      metrics = (await sceneMetrics(page))!,
      layout = computeLayout(
        canvas.width,
        canvas.height,
        Object.keys(metrics.stationCells),
      ),
      board = metrics.board.frame;
    expect(surface.x + surface.width).toBeLessThanOrEqual(viewport.width);
    expect(surface.y + surface.height).toBeLessThanOrEqual(viewport.height);
    for (const rect of [
      ...(board ? [board] : []),
      layout.pass,
      ...Object.values(metrics.stationCells),
      ...Object.values(metrics.blockedPlacements).map(({ bell }) => bell),
    ])
      expect(
        boxesIntersect(surface, {
          ...rect,
          x: canvas.x + rect.x,
          y: canvas.y + rect.y,
        }),
        `${viewport.width}×${viewport.height}: introduction must clear the kitchen`,
      ).toBe(false);
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/?preset=mixed&agents=6&theme=dinner&campaign=keep&stats");
  await expect(
    page.getByRole("button", { name: /^Codex, Blocked — .*open details$/ }),
  ).toHaveCount(1, { timeout: 7_000 });
  const url = page.url();
  await Promise.all([page.waitForNavigation(), replay.click()]);
  expect(page.url()).toBe(url);
  await expect(
    page.getByRole("button", {
      name: "Codex, Working — on the fire, open details",
    }),
  ).toHaveCount(1);
  await expect(explorer.locator("details")).toHaveCount(0);
  expect(sockets).toEqual([]);
  expect(escapedRequests).toEqual([]);
});

for (const viewport of [
  { width: 320, height: 320 },
  { width: 320, height: 640 },
  { width: 640, height: 720 },
  { width: 1024, height: 640 },
  { width: 1024, height: 768 },
  { width: 1280, height: 720 },
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
  { width: 640, height: 480 },
  { width: 375, height: 667 },
] as const) {
  test(`playground introduction stays clear of the kitchen at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const explorer = page.getByRole("complementary", {
        name: "Preview explorer",
      }),
      install = explorer.getByRole("link", { name: "Install for Herdr" }),
      replay = explorer.getByRole("button", { name: "Replay demo" });
    await page.setViewportSize(viewport);
    await page.goto("/?preset=blocked&agents=1&stats");
    for (const count of [1, 6, 12]) {
      await page.goto(`/?preset=blocked&agents=${count}&stats`);
      await expect
        .poll(
          async () =>
            Object.keys((await sceneMetrics(page))?.stationCells ?? {}).length,
        )
        .toBeGreaterThan(0);
      expect(
        await page.locator(".appShell").evaluate((shell) => ({
          width: shell.scrollWidth - shell.clientWidth,
          height: shell.scrollHeight - shell.clientHeight,
        })),
      ).toEqual({ width: 0, height: 0 });
      const pager = page.locator(".kitchenPager");
      if (await pager.count()) await expect(pager).toBeInViewport({ ratio: 1 });
      const surface = (await explorer.boundingBox())!,
        canvas = (await page.locator(".canvasHost").boundingBox())!,
        layout = computeLayout(
          canvas.width,
          canvas.height,
          Array.from({ length: count }, (_, index) => String(index)),
        ),
        metrics = (await sceneMetrics(page))!;
      for (const rect of [
        ...(metrics.board.frame ? [metrics.board.frame] : []),
        layout.pass,
        ...Object.values(metrics.stationCells),
        ...Object.values(metrics.blockedPlacements).map(({ bell }) => bell),
      ])
        expect(
          boxesIntersect(surface, {
            ...rect,
            x: canvas.x + rect.x,
            y: canvas.y + rect.y,
          }),
          `${viewport.width}×${viewport.height}: explorer must clear kitchen controls`,
        ).toBe(false);
      for (const other of [
        placard(page),
        page.locator(".serviceStrip"),
        page.getByRole("button", { name: "Open settings" }),
        page.getByRole("button", { name: "Freezer" }),
        page.locator(".kitchenPager"),
        page.locator(".chromeTools"),
      ]) {
        if (await other.isVisible())
          expect(
            boxesIntersect(surface, (await other.boundingBox())!),
            `${viewport.width}×${viewport.height}: explorer must clear ${await other.getAttribute("class")}`,
          ).toBe(false);
      }
      await openExplorer(page);
      await install.click({ trial: true });
      await replay.click({ trial: true });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
    }
  });
}

test("preview explorer reloads shareable scenes and preserves larger URL rosters", async ({
  page,
}) => {
  const sockets: string[] = [],
    escapedRequests: string[] = [];
  page.on("websocket", (socket) => sockets.push(socket.url()));
  page.on("request", (request) => {
    if (new URL(request.url()).origin !== visualOrigin)
      escapedRequests.push(request.url());
  });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/?preset=working&agents=2&theme=dinner&stats");
  const explorer = page.getByRole("complementary", {
      name: "Preview explorer",
    }),
    demoPlacard = placard(page);
  await openExplorer(page);
  await expect(demoPlacard).toContainText("Nothing here is real.");
  await explorer
    .getByRole("combobox", { name: "Scene" })
    .selectOption("blocked");
  await explorer.getByRole("button", { name: "Load preview" }).click();
  await expect(page).toHaveURL(
    /\?preset=blocked&agents=2&theme=dinner&stats=?$/,
  );
  await expect(
    page.locator('.stationA11yMirror button[aria-label*="Blocked —"]'),
  ).toHaveCount(2);
  await openExplorer(page);
  await explorer.getByRole("combobox", { name: "Cooks" }).selectOption("0");
  await explorer.getByRole("button", { name: "Load preview" }).click();
  await expect(page).toHaveURL(
    /\?preset=blocked&agents=0&theme=dinner&stats=?$/,
  );
  await expect(page.locator(".stationA11yMirror button")).toHaveCount(0);
  await openExplorer(page);
  await explorer.getByRole("combobox", { name: "Cooks" }).selectOption("12");
  await explorer.getByRole("combobox", { name: "Scene" }).selectOption("mixed");
  await explorer.getByRole("button", { name: "Load preview" }).click();
  await expect(page).toHaveURL(
    /\?preset=mixed&agents=12&theme=dinner&stats=?$/,
  );
  await openExplorer(page);
  await expect(explorer.getByRole("combobox", { name: "Scene" })).toHaveValue(
    "mixed",
  );
  await expect(explorer.getByRole("combobox", { name: "Cooks" })).toHaveValue(
    "12",
  );
  await expect(page.locator(".stationA11yMirror button")).toHaveCount(12);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await expect(
    explorer.getByRole("link", { name: "Install for Herdr" }),
  ).toHaveAttribute(
    "href",
    "https://github.com/funsaized/herdr-mise#quick-start",
  );
  await expect(explorer.getByRole("link", { name: "Source" })).toHaveAttribute(
    "href",
    "https://github.com/funsaized/herdr-mise",
  );
  await expect(
    page.getByRole("button", {
      name: /^Codex, Blocked — .*open details$/,
    }),
  ).toHaveCount(1, { timeout: 7_000 });
  const currentUrl = page.url();
  await Promise.all([
    page.waitForNavigation(),
    explorer.getByRole("button", { name: "Replay demo" }).click(),
  ]);
  expect(page.url()).toBe(currentUrl);
  await expect(
    page.getByRole("button", {
      name: "Codex, Working — on the fire, open details",
    }),
  ).toHaveCount(1);
  const explorerBox = await explorer.boundingBox(),
    placardBox = await demoPlacard.boundingBox();
  expect(explorerBox).not.toBeNull();
  expect(placardBox).not.toBeNull();
  expect(explorerBox!.x).toBeGreaterThanOrEqual(0);
  expect(explorerBox!.x + explorerBox!.width).toBeLessThanOrEqual(320);
  expect(boxesIntersect(explorerBox!, placardBox!)).toBe(false);
  await page.goto("/?preset=mixed&agents=30");
  await expect(page.locator(".disconnectScrim")).toHaveCount(0);
  await openExplorer(page);
  await expect(explorer.getByRole("combobox", { name: "Cooks" })).toHaveValue(
    "30",
  );
  await expect(
    explorer.getByRole("option", { name: "30 — URL roster", selected: true }),
  ).toHaveCount(1);
  expect(sockets).toEqual([]);
  expect(escapedRequests).toEqual([]);
});

test("TUI recording controls stay accessible, bounded, and isolated", async ({
  page,
}) => {
  const errors = watchErrors(page);
  const sockets: string[] = [],
    escapedRequests: string[] = [];
  page.on("websocket", (socket) => sockets.push(socket.url()));
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin !== visualOrigin || url.port === "8686")
      escapedRequests.push(request.url());
  });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/?preset=working&agents=6");
  await expect(placard(page)).toBeVisible();
  const figureBox = page.getByRole("figure", {
      name: "herdr-mise TUI demo recording",
    }),
    settings = page.getByRole("button", { name: "Open settings" }),
    trigger = page
      .locator(".chromeTools")
      .getByRole("button", { name: "Terminal view", exact: true }),
    figure = page.locator(".visualTuiFigure video"),
    description =
      "A 30-second captioned tour of the herdr-mise terminal UI on deterministic demo data: jumping to the blocked cook, station details, help, the service recap, workspace scope, and the walk-in freezer.";
  // The recording is a persistent tools trigger until it is expanded.
  await expect(trigger).toBeVisible();
  await expect(trigger).toContainText("Terminal view");
  await expect(figureBox).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Stop animation" }),
  ).toHaveCount(0);

  await trigger.click();
  await expect(figureBox).toBeVisible();
  await expect(figureBox).toHaveAttribute(
    "aria-describedby",
    "tui-demo-description",
  );
  await expect(page.locator("#tui-demo-description")).toHaveText(description);
  await expect(
    page.getByText(
      "Headless recording of herdr-mise --tui using deterministic demo data.",
    ),
  ).toBeVisible();
  await expect(figure).toBeVisible();
  await expect(figure).toHaveAttribute(
    "aria-label",
    "Recording of the herdr-mise terminal demo kitchen.",
  );
  await expect(figure).toHaveAttribute("poster", "/tui-demo-poster.png");
  await expect(figure.locator("track")).toHaveAttribute("src", "/tui-demo.vtt");
  // Normal motion plays the muted, looping video; time actually advances.
  await expect
    .poll(() => figure.evaluate((video: HTMLVideoElement) => video.paused))
    .toBe(false);
  await expect
    .poll(() => figure.evaluate((video: HTMLVideoElement) => video.currentTime))
    .toBeGreaterThan(0.5);
  expect(
    await figure.evaluate((video: HTMLVideoElement) => [
      video.muted,
      video.loop,
      video.videoWidth,
      video.currentSrc.replace(/^.*\//, ""),
    ]),
  ).toEqual([
    true,
    true,
    1128,
    expect.stringMatching(/^tui-demo\.(mp4|webm)$/),
  ]);
  const stop = page.getByRole("button", { name: "Stop animation" }),
    collapse = figureBox.getByRole("button", { name: "Collapse recording" });
  await expect(stop).toBeVisible();
  const mediaBox = (await figure.boundingBox())!,
    stopBox = (await stop.boundingBox())!,
    expandedBox = (await figureBox.boundingBox())!;
  expect(expandedBox.x).toBeGreaterThanOrEqual(0);
  expect(expandedBox.y).toBeGreaterThanOrEqual(0);
  expect(expandedBox.x + expandedBox.width).toBeLessThanOrEqual(1280);
  expect(expandedBox.y + expandedBox.height).toBeLessThanOrEqual(720);
  expect(boxesIntersect(mediaBox, stopBox)).toBe(false);
  await expect(collapse).toBeVisible();

  await stop.click();
  await expect
    .poll(() => figure.evaluate((video: HTMLVideoElement) => video.paused))
    .toBe(true);
  const stoppedAt = await figure.evaluate(
    (video: HTMLVideoElement) => video.currentTime,
  );
  await page.waitForTimeout(400);
  expect(
    await figure.evaluate((video: HTMLVideoElement) => video.currentTime),
  ).toBe(stoppedAt);
  // Restart rewinds to the start of the tour and plays again.
  await page.getByRole("button", { name: "Restart animation" }).click();
  await expect(stop).toBeVisible();
  await expect
    .poll(() => figure.evaluate((video: HTMLVideoElement) => video.paused))
    .toBe(false);
  expect(
    await figure.evaluate((video: HTMLVideoElement) => video.currentTime),
  ).toBeLessThan(stoppedAt);
  await collapse.click();
  await expect(figureBox).toHaveCount(0);
  await expect(trigger).toBeFocused();

  // Escape collapses the recording but keeps the freezer, restoring the trigger.
  await page.getByRole("button", { name: "Freezer" }).click();
  await trigger.click();
  await expect(figureBox).toBeVisible();
  await expect(figure).toHaveCSS("object-fit", "contain");
  const freezer = page.getByRole("button", { name: "Freezer" });
  await freezer.focus();
  await page.keyboard.press("Escape");
  await expect(figureBox).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(freezer).toHaveAttribute("aria-pressed", "true");

  // Opening settings also collapses the recording and restores its trigger.
  await trigger.click();
  await expect(figureBox).toBeVisible();
  await settings.focus();
  await page.keyboard.press("Enter");
  await expect(figureBox).toHaveCount(0);
  await expect(
    page.getByRole("complementary", { name: "Settings" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings).toBeFocused();

  await page.waitForTimeout(6_500);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(placard(page)).toBeVisible();
  expect(sockets).toEqual([]);
  expect(escapedRequests).toEqual([]);
  expect(errors).toEqual([]);
});

test("TUI recording respects viewport bounds and serves local assets", async ({
  page,
  request,
}) => {
  const errors = watchErrors(page);
  const sockets: string[] = [],
    escapedRequests: string[] = [];
  page.on("websocket", (socket) => sockets.push(socket.url()));
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin !== visualOrigin || url.port === "8686")
      escapedRequests.push(request.url());
  });
  await page.setViewportSize({ width: 901, height: 641 });
  await page.goto("/?preset=working&agents=6");
  await expect(placard(page)).toBeVisible();
  const figureBox = page.getByRole("figure", {
      name: "herdr-mise TUI demo recording",
    }),
    figure = page.locator(".visualTuiFigure video"),
    trigger = page
      .locator(".chromeTools")
      .getByRole("button", { name: "Terminal view", exact: true }),
    freezer = page.getByRole("button", { name: "Freezer" });
  // The recording only exists once expanded; the trigger is the persistent node.
  await expect(trigger).toBeVisible();
  await expect(trigger).toContainText("Terminal view");
  await expect(figureBox).toHaveCount(0);
  await trigger.click();
  await expect(figureBox).toBeVisible();
  const boundaryExpandedBox = (await figureBox.boundingBox())!;
  expect(boundaryExpandedBox.x).toBeGreaterThanOrEqual(0);
  expect(boundaryExpandedBox.y).toBeGreaterThanOrEqual(0);
  expect(boundaryExpandedBox.x + boundaryExpandedBox.width).toBeLessThanOrEqual(
    901,
  );
  expect(
    boundaryExpandedBox.y + boundaryExpandedBox.height,
  ).toBeLessThanOrEqual(641);
  const placardBox = (await placard(page).boundingBox())!;
  expect(boxesIntersect(boundaryExpandedBox, placardBox)).toBe(false);
  expect(
    boxesIntersect(boundaryExpandedBox, (await trigger.boundingBox())!),
  ).toBe(false);
  const expandedControlsBox = (await page
      .locator(".visualTuiControls")
      .boundingBox())!,
    expandedMediaBox = (await figure.boundingBox())!;
  expect(boxesIntersect(expandedMediaBox, expandedControlsBox)).toBe(false);
  await page.getByRole("button", { name: "Collapse recording" }).click();
  await expect(figureBox).toHaveCount(0);

  await freezer.click();
  await trigger.click();
  await expect(figureBox).toBeVisible();
  await page.setViewportSize({ width: 900, height: 700 });
  await expect(figureBox).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 1000, height: 640 });
  await expect(figureBox).toBeInViewport({ ratio: 1 });
  await expectPreviewAssets(request);
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute(
    "content",
    "https://herdr-mise.s11a.com/og.png",
  );
  const socialAlt =
    "Codex blocked on checkout-api in the herdr-mise DEMO SERVICE kitchen.";
  await expect(page.locator('meta[property="og:image:alt"]')).toHaveAttribute(
    "content",
    socialAlt,
  );
  await expect(page.locator('meta[name="twitter:image:alt"]')).toHaveAttribute(
    "content",
    socialAlt,
  );
  await page.waitForTimeout(6_500);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(placard(page)).toBeVisible();
  expect(sockets).toEqual([]);
  expect(escapedRequests).toEqual([]);
  expect(errors).toEqual([]);
});

test("reduced motion starts stopped and allows explicit TUI video playback", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?preset=blocked&agents=1");
  const figure = page.locator(".visualTuiFigure video");
  const paused = () =>
    figure.evaluate((video: HTMLVideoElement) => video.paused);
  await expect(figure).toHaveCount(0);
  await page
    .getByRole("button", { name: "Terminal view", exact: true })
    .click();
  await expect(figure).toBeVisible();
  // Reduced motion shows the poster and never starts playback by itself.
  await expect(figure).toHaveAttribute("poster", "/tui-demo-poster.png");
  await page.waitForTimeout(500);
  expect(await paused()).toBe(true);
  expect(
    await figure.evaluate((video: HTMLVideoElement) => video.currentTime),
  ).toBe(0);
  await page.getByRole("button", { name: "Restart animation" }).click();
  await expect.poll(paused).toBe(false);
  await expect(
    page.getByRole("button", { name: "Stop animation" }),
  ).toBeVisible();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(paused).toBe(true);
  await expect(
    page.getByRole("button", { name: "Restart animation" }),
  ).toBeVisible();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect.poll(paused).toBe(false);
  expect((await request.get("/tui-demo-poster.png")).status()).toBe(200);
});

test("station controls share one tab stop and restore focus after details close", async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?preset=working&agents=2&stats");
  const station = page.getByRole("button", {
    name: "mise-01, Working — on the fire, open details",
  });
  await expect(station).toHaveAttribute("tabindex", "0");
  await station.evaluate((element) => (element as HTMLButtonElement).click());
  const panel = page.getByRole("complementary", { name: "mise-01 details" });
  await expect(panel).toBeVisible();
  await expect(panel).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("complementary", { name: "mise-01 details" }),
  ).toHaveCount(0);
  await expect(station).toBeFocused();
  // A stationary pointer must not override the cook chosen by keyboard.
  const first = Object.values((await sceneMetrics(page))!.stationCells)[0]!;
  await page.mouse.move(first.x + first.width / 2, first.y + first.height / 2);
  const tooltip = page.getByRole("tooltip");
  await expect(tooltip).toContainText("mise-01");
  await page.keyboard.press("ArrowRight");
  await expect(tooltip).toContainText("mise-02");
  await expect(station).toHaveAttribute("tabindex", "-1");
  await expect(
    page.getByRole("button", {
      name: "mise-02, Working — on the fire, open details",
    }),
  ).toBeFocused();
});

test("settings restores focus to its visible trigger", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?preset=working&agents=1");
  const trigger = page.getByRole("button", { name: "Open settings" });
  await trigger.click();
  await expect(
    page.getByRole("complementary", { name: "Settings" }),
  ).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

test("six cooks fit in the recap without scrolling past the summary", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/?preset=mixed&agents=6");
  const recap = page.locator(".serviceRecap");
  await recap.locator("summary").click();
  await expect(recap.locator("tbody tr")).toHaveCount(6);
  for (const viewport of [
    { width: 1280, height: 720 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await expect(recap.locator("tbody tr").last()).toBeInViewport({ ratio: 1 });
  }
});

test("narrow demo opens one panel at a time and closes it on an outside click", async ({
  page,
}) => {
  await page.setViewportSize({ width: 400, height: 700 });
  await page.goto("/?preset=blocked&agents=1");
  await page.getByRole("button", { name: "Open settings" }).click();
  await expect(placard(page)).toBeVisible();
  const recap = page.locator(".serviceRecap");
  // Playwright refuses the click if the placard or panel intercepts it.
  await recap.locator("summary").click();
  await expect(recap).toHaveAttribute("open");
  await expect(
    page.getByRole("complementary", { name: "Settings" }),
  ).toHaveCount(0);
  await page.mouse.click(4, 200);
  await expect(recap).not.toHaveAttribute("open");
  await recap.locator("summary").click();
  await expect(recap.locator("thead th")).toHaveText([
    "Cook",
    "Blocked",
    "Working",
  ]);
  const row = recap.locator("tbody tr").first();
  await expect(row.locator("td").first()).toContainText(
    /1 wait.*Median.*Worst/,
  );
  await expect(row.locator("td").last()).toContainText("0 plated · 0 ended");
  await expect(
    recap.getByRole("navigation", { name: "Recap pages" }),
  ).toHaveCount(0);
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto("/?preset=blocked&agents=30");
  await page.getByRole("button", { name: "Open settings" }).click();
  await recap.locator("summary").click();
  const content = recap.locator(":scope > div");
  await expect(content).toBeInViewport({ ratio: 1 });
  await expect(
    page.getByRole("complementary", { name: "Settings" }),
  ).toHaveCount(0);
  expect(
    await content.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const top = document.elementFromPoint(
        box.left + box.width / 2,
        box.top + box.height / 2,
      );
      return element.contains(top);
    }),
  ).toBe(true);
  await recap.getByRole("button", { name: "Next" }).click();
  await expect(
    recap.getByRole("navigation", { name: "Recap pages" }),
  ).toContainText("Page 2 of 2");
});

test("chrome surfaces honor reduced transparency without obscuring attention", async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== "chromium", "CDP emulation is Chromium-only");
  const errors = watchErrors(page);
  // Playwright has no prefers-reduced-transparency option, so drive Chromium's
  // media emulation directly through CDP.
  const client = await page.context().newCDPSession(page);
  await client.send("Emulation.setEmulatedMedia", {
    media: "",
    features: [{ name: "prefers-reduced-transparency", value: "reduce" }],
  });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/?preset=blocked&agents=1&stats");
  await expect(page.getByRole("button", { name: /Blocked — / })).toBeAttached({
    timeout: 15_000,
  });
  // The media feature must actually be emulated, not merely requested.
  expect(
    await page.evaluate(
      () => matchMedia("(prefers-reduced-transparency: reduce)").matches,
    ),
  ).toBe(true);

  for (const selector of [
    ".serviceStrip",
    ".chromeFooter",
    ".visualExplorer",
  ]) {
    const surface = page.locator(selector).first();
    await expect(surface).toBeVisible();
    const styles = await surface.evaluate((element) => {
      const computed = getComputedStyle(element);
      return {
        backdrop: computed.getPropertyValue("backdrop-filter"),
        background: computed.backgroundColor,
      };
    });
    // Persistent chrome falls back to an opaque, unblurred surface.
    expect(["none", ""]).toContain(styles.backdrop);
    expect(styles.background).toMatch(/^rgb\(/);
  }
  // Test the built stylesheet in both directions. A missing blur would also
  // pass the opaque checks, even when the browser supports it.
  await client.send("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-reduced-transparency", value: "no-preference" },
    ],
  });
  const explorer = page.locator(".visualExplorer");
  await expect(explorer).toHaveCSS("backdrop-filter", /^blur\(.+\)$/);
  await expect(explorer).toHaveCSS("background-color", /^rgba\(/);
  const summary = page.getByRole("region", {
    name: "Observed service summary",
  });
  await expect(summary).toBeVisible();
  await expect(summary).toContainText("Blocked");
  expect(errors).toEqual([]);
});

test("station details open on the roomier side with the pane locator in view", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto("/?preset=attention&agents=6");
  const station = page.getByRole("button", { name: /^Codex, Blocked/ });
  await expect(station).toHaveCount(1, { timeout: 10_000 });
  await station.evaluate((element: HTMLElement) => element.click());
  const details = page.getByRole("complementary", { name: "Codex details" });
  await expect(details).toBeVisible();
  // Prefer the side with more usable space, including the blocked action above it.
  const { stations } = computeLayout(
    1280,
    720,
    Array.from({ length: 6 }, (_, i) => String(i)),
  );
  const anchor = stations[0]!,
    strip = (await page.locator(".serviceStrip").boundingBox())!;
  const locator = details.getByRole("button", { name: "Copy locator" }),
    locatorBox = (await locator.boundingBox())!,
    detailsBox = (await details.boundingBox())!;
  const roomAbove =
      anchor.y -
      (detailsBox.x < strip.x + strip.width ? strip.y + strip.height + 8 : 8),
    roomBelow = 720 - 8 - (anchor.y + anchor.height);
  await expect(details).toHaveAttribute(
    "data-placement",
    roomAbove > roomBelow ? "above" : "below",
  );
  expect(boxesIntersect(detailsBox, anchor)).toBe(false);
  expect(boxesIntersect(detailsBox, strip)).toBe(false);
  expect(await details.evaluate((element) => element.scrollTop)).toBe(0);
  expect(locatorBox.y).toBeGreaterThanOrEqual(detailsBox.y);
  expect(locatorBox.y + locatorBox.height).toBeLessThanOrEqual(
    detailsBox.y + detailsBox.height,
  );
  expect(detailsBox.y).toBeGreaterThanOrEqual(0);
  expect(detailsBox.y + detailsBox.height).toBeLessThanOrEqual(720);
});
