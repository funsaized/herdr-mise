import { defineConfig } from "@playwright/test";
import { visualOrigin, visualPort } from "../e2e/visual-origin";
const endurance = process.env.HERDR_MISE_ENDURANCE === "1",
  durationMinutes = Number(
    process.env.HERDR_MISE_ENDURANCE_DURATION_MINUTES ?? "480",
  );
export default defineConfig({
  testDir: ".",
  testMatch: endurance ? "endurance.perf.spec.ts" : "client.perf.spec.ts",
  timeout: endurance ? durationMinutes * 60_000 + 300_000 : 60_000,
  workers: endurance ? 1 : undefined,
  retries: 0,
  use: {
    baseURL: visualOrigin,
    trace: endurance ? "off" : "retain-on-failure",
    screenshot: "only-on-failure",
    launchOptions: { args: ["--use-angle=metal"] },
  },
  webServer: endurance
    ? undefined
    : {
        command: `npm run build && npm --prefix client run preview -- --host 127.0.0.1 --strictPort --port ${visualPort}`,
        cwd: "..",
        url: visualOrigin,
        reuseExistingServer: false,
        timeout: 30_000,
      },
  reporter: [
    ["line"],
    ["html", { outputFolder: "artifacts/report", open: "never" }],
  ],
  outputDir: "artifacts/results",
});
