import assert from "node:assert/strict";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import type { Rect } from "../client/src/scene/layout";

export const COUNTS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;

export function watchErrors(page: Page) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("requestfailed", (request) =>
    errors.push(
      `${request.method()} ${request.url()}: ${request.failure()?.errorText ?? "request failed"}`,
    ),
  );
  return errors;
}

export type MotionMetrics =
  import("../client/src/scene/kitchen-scene").SceneMetrics;

export type Box = Rect;

export const sceneMetrics = (page: Page) =>
  page.evaluate(() =>
    (
      window as typeof window & { __miseSceneMetrics?: () => MotionMetrics }
    ).__miseSceneMetrics?.(),
  );

export function disableWebGL() {
  const original = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (
    this: HTMLCanvasElement,
    ...args: Parameters<typeof original>
  ) {
    if (String(args[0]).includes("webgl")) return null;
    return Reflect.apply(original, this, args);
  } as typeof original;
}

export async function expectPreviewAssets(request: APIRequestContext) {
  expect((await request.get("/tui-demo.gif")).status()).toBe(200);
  expect((await request.get("/tui-demo-poster.png")).status()).toBe(200);
  for (const [path, type] of [
    ["/tui-demo.mp4", "video/mp4"],
    ["/tui-demo.webm", "video/webm"],
    ["/tui-demo.vtt", "text/vtt"],
  ] as const) {
    const response = await request.get(path);
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain(type);
    if (type === "text/vtt") {
      const captions = await response.text();
      expect(captions.startsWith("WEBVTT")).toBe(true);
      expect(captions).toContain("[b] Jump straight to the cook blocked");
    }
  }
  expect((await request.get("/og.png")).status()).toBe(200);
}

export async function openExplorer(page: Page) {
  const explorer = page.getByRole("complementary", {
    name: "Preview explorer",
  });
  await expect(explorer).toBeVisible();
  const preview = explorer.getByRole("button", { name: "Preview controls" });
  if (await preview.isVisible()) await preview.press("Enter");
  await expect(explorer.getByRole("combobox", { name: "Scene" })).toBeVisible();
}

export const placard = (page: Page) =>
  page.getByRole("status").filter({ hasText: "DEMO SERVICE" });

export function boxesIntersect(first: Box, second: Box) {
  return !(
    first.x + first.width <= second.x ||
    second.x + second.width <= first.x ||
    first.y + first.height <= second.y ||
    second.y + second.height <= first.y
  );
}

const FULL_STATUSES = new Set([
  "PREP",
  "FIRE",
  "AT THE PASS",
  "BLOCKED",
  "PLATED",
  "86'D",
  "WORK RESUMED",
  "UNKNOWN · PREP",
]);

export function expectInside(inner: Box, outer: Box, tolerance = 3) {
  if (
    inner.x >= outer.x - tolerance &&
    inner.y >= outer.y - tolerance &&
    inner.x + inner.width <= outer.x + outer.width + tolerance &&
    inner.y + inner.height <= outer.y + outer.height + tolerance
  )
    return;
  assert.fail(`${JSON.stringify(inner)} is outside ${JSON.stringify(outer)}`);
}

// These are pure comparisons. Recording a Playwright step for every pair of
// labels over an entire shift eventually costs more than a sample interval.
export function assertStationLayout(metrics: MotionMetrics, viewport: Box) {
  const cells: Box[] = [],
    labels: Box[] = [];
  for (const [id, cell] of Object.entries(metrics.stationCells)) {
    const name = metrics.stationNameBounds[id]!,
      status = metrics.stationStatusBounds[id]!;
    assert(name.text.trim(), `Missing name for ${id}`);
    assert(FULL_STATUSES.has(status.text), `${id} has status "${status.text}"`);
    expectInside(cell, viewport);
    assert(
      !cells.some((other) => boxesIntersect(cell, other)),
      `Overlapping station ${id}`,
    );
    cells.push(cell);
    for (const label of [name, status]) {
      expectInside(label, cell);
      expectInside(label, viewport);
      assert(
        !labels.some((other) => boxesIntersect(label, other)),
        `Overlapping label for ${id}`,
      );
      labels.push(label);
    }
  }
}

export async function cycleSceneFocus(page: Page, count: number) {
  const stationIds = new Set<string>(),
    boardIds = new Set<number>();
  for (let index = 0; index < count; index++) {
    await page.keyboard.press("ArrowRight");
    await expect
      .poll(async () => {
        const metrics = await sceneMetrics(page);
        return (
          Object.keys(metrics?.activeFocusBounds ?? {}).length +
          (metrics?.board.strokedIds.length ?? 0)
        );
      })
      .toBe(1);
    const focused = (await sceneMetrics(page))!,
      [stationId] = Object.keys(focused.activeFocusBounds),
      [boardId] = focused.board.strokedIds;
    if (stationId) {
      stationIds.add(stationId);
      expectInside(
        focused.activeFocusBounds[stationId]!,
        focused.stationCells[stationId]!,
      );
    } else if (boardId) boardIds.add(boardId);
  }
  return { stationIds, boardIds };
}

export async function assertResponsiveScene(
  page: Page,
  count: number,
  demo: boolean,
) {
  await page.evaluate(() => document.fonts.ready);
  await expect
    .poll(async () => {
      const metrics = await sceneMetrics(page),
        cells = Object.values(metrics?.stationCells ?? {}),
        viewport = page.viewportSize()!;
      return (
        metrics?.page.totalCount === count &&
        cells.length === metrics.page.visibleIds.length &&
        cells.every(
          (cell) =>
            cell.x >= 0 &&
            cell.y >= 0 &&
            cell.x + cell.width <= viewport.width &&
            cell.y + cell.height <= viewport.height,
        )
      );
    })
    .toBe(true);
  const metrics = (await sceneMetrics(page))!,
    viewport = { x: 0, y: 0, ...page.viewportSize()! };
  assertStationLayout(metrics, viewport);

  const settings = page.getByRole("button", { name: "Open settings" }),
    freezer = page.getByRole("button", { name: "Freezer" });
  await expect(settings).toBeVisible();
  await expect(freezer).toBeVisible();
  if (demo) {
    const banner = placard(page);
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("DEMO SERVICE");
    await expect(banner).toContainText("Nothing here is real.");
    const bannerBox = (await banner.boundingBox())!;
    expectInside(bannerBox, viewport);
    expect(boxesIntersect(bannerBox, (await settings.boundingBox())!)).toBe(
      false,
    );
    expect(boxesIntersect(bannerBox, (await freezer.boundingBox())!)).toBe(
      false,
    );
    if (viewport.width <= 480)
      await expect(banner.locator("small")).toBeHidden();
  }
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);

  await page.evaluate(() =>
    (document.activeElement as HTMLElement | null)?.blur(),
  );
  await cycleSceneFocus(page, metrics.page.visibleIds.length);
  await page.keyboard.press("Enter");
  await expect(
    page.locator(
      'aside[aria-label$="details"], aside[aria-label$="session summary"]',
    ),
  ).toBeVisible();
  // Keyboard focus can request a new font weight just before the next navigation.
  await page.evaluate(() => document.fonts.ready);
  await page.keyboard.press("Escape");
  await expect(
    page.locator('[aria-label="Agent stations"] button:focus'),
  ).toHaveCount(1);
  await expect
    .poll(async () => {
      const metrics = await sceneMetrics(page);
      return (
        Object.keys(metrics?.activeFocusBounds ?? {}).length +
        (metrics?.board.strokedIds.length ?? 0)
      );
    })
    .toBe(1);
}
