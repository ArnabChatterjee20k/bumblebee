import { defineConfig } from "@playwright/test";
import everyday from "./playwright.config";

const run = process.env.WIFI_PHONE ? `wifi-${process.env.WIFI_PHONE}` : "wifi";

/** Separate browsers on a simulated Wi-Fi. Needs Linux and root, see support/wifi.ts. */
export default defineConfig({
  ...everyday,
  testDir: "wifi",
  // Not where the other tests write: root owns these, and the person could not replace them.
  outputDir: `${run}-results`,
  reporter: [["list"], ["html", { open: "never", outputFolder: `${run}-report` }]],
  globalSetup: "./support/wifi-setup.ts",
  // Several browsers each, and the speed is measured.
  workers: 1,
  timeout: 120_000,
});
