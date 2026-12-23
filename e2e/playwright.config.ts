import { defineConfig, devices } from "@playwright/test";
import { networkAddress } from "./support/bumblebee";

const inCi = Boolean(process.env.CI);
// Pages are opened at this computer's own network address, which a proxy can't reach.
const noProxy = [process.env.NO_PROXY, networkAddress()].filter(Boolean).join(",");

export default defineConfig({
  testDir: "tests",
  outputDir: "test-results",
  fullyParallel: true,
  workers: 4,
  forbidOnly: inCi,
  // A test that only passes the second time is reported and still fails the run.
  retries: inCi ? 1 : 0,
  failOnFlakyTests: true,
  timeout: 60_000,
  expect: { timeout: 20_000 },
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]],
  use: {
    ...devices["Desktop Chrome"],
    actionTimeout: 15_000,
    navigationTimeout: 15_000,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    launchOptions: {
      // Without a UTF-8 locale Chromium on Linux can't open files with names like “गोवा.jpg”.
      env: { ...process.env, NO_PROXY: noProxy, no_proxy: noProxy, LC_ALL: "C.UTF-8" },
    },
  },
});
