import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test as base, type BrowserContext } from "@playwright/test";

// Playwright normally emulates focus on every page. Only the initial context
// of a Chromium connection with noDefaults preserves real tab visibility.
export const test = base.extend<{ tabs: BrowserContext }>({
  tabs: async ({ playwright }, run) => {
    const profile = await mkdtemp(join(tmpdir(), "mise-tabs-"));
    const chrome = spawn(
      playwright.chromium.executablePath(),
      [
        "--headless",
        "--remote-debugging-address=127.0.0.1",
        "--remote-debugging-port=0",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--no-first-run",
        "--no-default-browser-check",
        "--use-angle=metal",
        `--user-data-dir=${profile}`,
        "about:blank",
      ],
      { stdio: "ignore" },
    );
    try {
      await once(chrome, "spawn");
      const portFile = join(profile, "DevToolsActivePort");
      await expect(async () => {
        expect(await readFile(portFile, "utf8")).toMatch(/^\d+\n/);
      }).toPass({ timeout: 10_000 });
      const [port] = (await readFile(portFile, "utf8")).split("\n");
      const browser = await playwright.chromium.connectOverCDP(
        `http://127.0.0.1:${port}`,
        { noDefaults: true },
      );
      try {
        await run(browser.contexts()[0]!);
      } finally {
        await browser.close();
      }
    } finally {
      if (
        chrome.pid &&
        chrome.exitCode === null &&
        chrome.signalCode === null
      ) {
        const exited = once(chrome, "exit");
        chrome.kill();
        await exited;
      }
      await rm(profile, { recursive: true, force: true });
    }
  },
});
