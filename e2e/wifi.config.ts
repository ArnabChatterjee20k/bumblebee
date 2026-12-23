import { defineConfig } from "@playwright/test";
import everyday from "./playwright.config";

/** Separate browsers on a simulated Wi-Fi. Needs Linux and root, see support/wifi.ts. */
export default defineConfig({
  ...everyday,
  testDir: "wifi",
  globalSetup: "./support/wifi-setup.ts",
  // Several browsers each, and the speed is measured.
  workers: 1,
  timeout: 120_000,
});
