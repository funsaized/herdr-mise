import { test, expect, type Page } from "@playwright/test";
import {
  COUNTS,
  watchErrors,
  sceneMetrics,
  placard,
  boxesIntersect,
} from "./visual-helpers";

test("attention demo identifies Codex blocking checkout-api and resuming", async ({
  page,
}) => {
  test.setTimeout(30_000);
  const errors = watchErrors(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/?preset=attention&agents=6&theme=light&stats");
  await expect(placard(page)).toBeVisible();
  await expect(
    page
      .getByRole("navigation", { name: "Agent stations" })
      .getByRole("button"),
  ).toHaveCount(6);
  await expect(
    page.getByRole("button", {
      name: "Codex, Working — on the fire, open details",
    }),
  ).toBeVisible();
  const codex = page.getByRole("button", {
      name: /Codex, Blocked — at the pass.*open details/,
    }),
    details = page.getByRole("complementary", { name: "Codex details" });
  await expect(codex).toBeVisible({ timeout: 6_000 });
  await expect(
    page.locator('.stationA11yMirror button[aria-label*="Blocked —"]'),
  ).toHaveCount(1);
  await codex.evaluate((element: HTMLElement) => element.click());
  await expect(details).toContainText("BLOCKED — AT THE PASS");
  await expect(details).toContainText("checkout-api");
  await expect
    .poll(async () => sceneMetrics(page))
    .toMatchObject({
      blockedIndicators: 1,
      motion: {
        reduced: true,
        activeParticles: 0,
        activeTransitions: 0,
        activeBusserSweeps: 0,
        continuous: false,
      },
    });
  await expect(details).toContainText("WORKING — ON THE FIRE", {
    timeout: 7_000,
  });
  await expect(details).toContainText("checkout-api");
  await expect(
    page.getByRole("button", {
      name: "Codex, Working — on the fire, open details",
    }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  expect(errors).toEqual([]);
});

test("freezer matrix discloses and traverses 0 4 12 and 50 retained sessions", async ({
  page,
}) => {
  const errors = watchErrors(page);
  for (const [viewport, capacity] of [
    [{ width: 1280, height: 720 }, 20],
    [{ width: 320, height: 640 }, 2],
  ] as const) {
    for (const total of [0, 4, 12, 50]) {
      await page.setViewportSize(viewport);
      await page.goto(`/?preset=ended&agents=${total}&stats`);
      await page.getByRole("button", { name: "Freezer" }).click();
      await expect
        .poll(async () => sceneMetrics(page))
        .toMatchObject({
          view: "freezer",
          endedEntries: total,
          visibleSpirits: Math.min(total, capacity),
        });
      const visible = Math.min(total, capacity);
      await expect(
        page
          .getByRole("navigation", { name: "Ended chefs" })
          .getByRole("button"),
      ).toHaveCount(total);
      const inspector = await page.locator(".freezerInspector").boundingBox();
      expect(inspector).not.toBeNull();
      await expect(page.locator(".serviceStrip")).toBeHidden();
      await expect(page.locator(".chromeFooter")).toBeVisible();
      for (const control of await page
        .locator(".chromeFooter, .demoPlacard:visible, .visualExplorer:visible")
        .all()) {
        expect(boxesIntersect(inspector!, (await control.boundingBox())!)).toBe(
          false,
        );
      }
      const bounds = Object.values(
        (await sceneMetrics(page))!.spiritPoseBounds,
      );
      expect(bounds).toHaveLength(visible);
      for (const cook of bounds)
        expect(
          boxesIntersect(inspector!, cook),
          "the list must not cover a visible cook",
        ).toBe(false);
      if (total === 4) {
        for (const cook of bounds) {
          await page.mouse.click(
            cook.x + cook.width / 2,
            cook.y + cook.height / 2,
          );
          await expect(
            page.getByRole("complementary", { name: /session summary$/ }),
          ).toBeVisible();
          await page.keyboard.press("Escape");
        }
      }
      const retention = total === 50 ? ", latest 50 retained" : "";
      await expect(page.getByLabel("Agent state announcements")).toHaveText(
        total === 0
          ? "Freezer empty, no ended sessions"
          : `Freezer, ${visible} decorative spirits, ${total} inspectable sessions${visible < total ? `, ${total - visible} not shown as spirits` : ""}${retention}`,
      );
      if (total > 0) {
        const buttons = page
          .getByRole("navigation", { name: "Ended chefs" })
          .getByRole("button");
        expect(
          await buttons.evaluateAll((items) =>
            items.map((item) => item.getAttribute("data-agent-id")),
          ),
        ).toEqual(
          Array.from(
            { length: total },
            (_, index) => `visual-agent-${total - index}`,
          ),
        );
        await buttons.last().click();
        const summary = page.getByRole("complementary", {
          name: "mise-01 session summary",
        });
        await expect(summary).toBeVisible();
        if (viewport.width === 320) {
          const inspector = await page
              .locator(".freezerInspector")
              .boundingBox(),
            service = await page.locator(".chromeFooter").boundingBox(),
            summaryBox = await summary.boundingBox();
          expect(inspector).not.toBeNull();
          expect(service).not.toBeNull();
          expect(summaryBox).not.toBeNull();
          expect(boxesIntersect(inspector!, service!)).toBe(false);
          expect(boxesIntersect(inspector!, summaryBox!)).toBe(false);
        }
        await page.keyboard.press("Escape");
        await expect(buttons.last()).toBeFocused();
      }
      if (total === 4) {
        await page.getByRole("button", { name: "Freezer" }).click();
        await expect
          .poll(async () => (await sceneMetrics(page))?.view)
          .toBe("kitchen");
        // The same locations opened these summaries in the other room.
        for (const cook of bounds) {
          await page.mouse.click(
            cook.x + cook.width / 2,
            cook.y + cook.height / 2,
          );
          await expect(
            page.getByRole("complementary", { name: /session summary$/ }),
          ).toHaveCount(0);
        }
        expect((await sceneMetrics(page))!.spiritPoseBounds).toEqual({});
      }
      if (total === 12 && viewport.width === 1280) {
        expect(
          new Set(
            bounds.map(
              ({ width, height }) =>
                `${Math.round(width)}:${Math.round(height)}`,
            ),
          ).size,
        ).toBe(3);
      }
    }
  }
  expect(errors).toEqual([]);
});

const stateWords = {
  idle: "Idle — prepping",
  working: "Working — on the fire",
  blocked: "Blocked —",
  done: "Done — plated",
} as const;
const cooks = ["Codex", "Claude", "Hermes", "OpenClaw", "Gemini", "Aider"];

async function expectStations(
  page: Page,
  preset: keyof typeof stateWords | "mixed",
  count: number,
) {
  const controls = page.getByRole("navigation", { name: "Agent stations" }),
    tip = page.getByRole("tooltip"),
    identity = tip.locator("strong bdi"),
    names = Array.from({ length: count }, (_, index) => {
      if (preset !== "mixed")
        return `mise-${String(index + 1).padStart(2, "0")}`;
      const cycle = Math.floor(index / cooks.length) + 1;
      return cooks[index % cooks.length]! + (cycle === 1 ? "" : `-${cycle}`);
    });
  await expect(controls.getByRole("button")).toHaveCount(count);
  const visited = new Set<string>();
  for (let i = 0; i < count; i++) {
    await page.keyboard.press("ArrowRight");
    const name = await identity.first().innerText();
    const pane = names.indexOf(name) + 1;
    expect(pane, name).toBeGreaterThan(0);
    await expect(identity).toHaveText([name, new RegExp(`-${pane}$`)]);
    if (preset !== "mixed") await expect(tip).toContainText(stateWords[preset]);
    visited.add(name);
  }
  expect(visited).toEqual(new Set(names));
}

for (const preset of ["idle", "working", "blocked", "done", "mixed"] as const) {
  for (const count of COUNTS) {
    test(`${preset} x ${count} renders every station`, async ({ page }) => {
      const errors = watchErrors(page);
      await page.goto(`/?preset=${preset}&agents=${count}`);
      await expect(placard(page)).toBeVisible();
      await expectStations(page, preset, count);
      expect(errors).toEqual([]);
    });
  }
}

for (const count of COUNTS) {
  test(`ended x ${count} empties the kitchen onto the 86 board`, async ({
    page,
  }) => {
    const errors = watchErrors(page);
    for (const viewport of [
      { width: 1280, height: 720 },
      { width: 800, height: 500 },
    ]) {
      await page.setViewportSize(viewport);
      await page.goto(`/?preset=ended&agents=${count}&stats`);
      // Visual playground is demo: the emptied kitchen keeps the DEMO placard.
      await expect(placard(page)).toBeVisible();

      const navigation = page.getByRole("navigation", {
          name: "Agent stations",
        }),
        buttons = navigation.getByRole("button");
      await expect(buttons).toHaveCount(Math.min(3, count));
      await expect(navigation.locator('button[tabindex="0"]')).toHaveCount(1);
      await expect
        .poll(async () => sceneMetrics(page))
        .toMatchObject({
          board: { headers: ["COOK", "MISE TIME"] },
        });
      const painted = await sceneMetrics(page);
      expect(painted?.board.rows).toHaveLength(Math.min(3, count));
      for (const row of painted?.board.rows ?? []) {
        expect(row.text[1]).toMatch(/^(?:\d+:\d{2}|—)$/);
        expect(row.text[1]).not.toMatch(/\d+M/);
      }

      // Chrome tooltips remain station-only; board keyboard focus is the
      // chalk row stroke recorded by the Pixi draw branch.
      await page.keyboard.press("ArrowRight");
      await expect(page.getByRole("tooltip")).toHaveCount(0);
      await expect
        .poll(async () => (await sceneMetrics(page))?.board.strokedIds.length)
        .toBe(1);
      const focused = await sceneMetrics(page),
        focusedId = focused!.board.strokedIds[0]!,
        focusedName = focused!.board.rows.find((row) => row.id === focusedId)!
          .text[0];
      await page.keyboard.press("Enter");
      const summary = page.locator('aside[aria-label$="session summary"]');
      await expect(summary).toBeVisible();
      await expect(summary).toHaveAttribute(
        "aria-label",
        new RegExp(`^${focusedName} session summary$`, "i"),
      );
      await page.keyboard.press("Escape");

      const { x, y, width, height } = painted!.board.rows[0]!.rect;
      await page.mouse.click(x + width / 2, y + height / 2);
      await expect(summary).toBeVisible();
      await expect(summary).toContainText("86'D — SESSION ENDED");
      await expect(summary).toContainText("Done — plated");
    }
    expect(errors).toEqual([]);
  });
}

test("dinner theme URL selects the dark lighting setting", async ({ page }) => {
  await page.goto("/?preset=blocked&agents=12&theme=dinner");
  await expect(placard(page)).toBeVisible();
  await page.getByRole("button", { name: "Open settings" }).click();
  await expect(page.getByRole("button", { name: "Dinner" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

for (const theme of ["light", "dinner"] as const) {
  for (const count of [1, 6, 12] as const) {
    test(`visual-product mixed x ${count} x ${theme}`, async ({ page }) => {
      const errors = watchErrors(page);
      await page.goto(`/?preset=mixed&agents=${count}&theme=${theme}`);
      await expect(placard(page)).toBeVisible();
      await expectStations(page, "mixed", count);
      await page.getByRole("button", { name: "Open settings" }).click();
      await expect(
        page.getByRole("button", {
          name: theme === "dinner" ? "Dinner" : "Light",
        }),
      ).toHaveAttribute("aria-pressed", "true");
      expect(errors).toEqual([]);
    });
  }
}

test("an invalid preset keeps a valid URL roster and defaults a bad count to six", async ({
  page,
}) => {
  const errors = watchErrors(page);
  await page.goto("/?preset=bogus&agents=13");
  await expectStations(page, "mixed", 13);
  await page.goto("/?preset=bogus&agents=51");
  await expect(placard(page)).toBeVisible();
  await expectStations(page, "mixed", 6);
  expect(errors).toEqual([]);
});

test("visual mode never touches persisted storage", async ({ page }) => {
  await page.goto("/?preset=working&agents=2");
  await expect(placard(page)).toBeVisible();
  await page.getByRole("button", { name: "Open settings" }).click();
  await page.getByRole("switch", { name: "Service bell" }).click();
  await page.getByRole("button", { name: "Dinner" }).click();
  await page.getByRole("button", { name: "Close settings" }).click();
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual([]);
  await page.reload();
  await expect(placard(page)).toBeVisible();
});
