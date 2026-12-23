import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

/** The tests for a real Android phone or emulator that `adb` reaches. There is one phone, so one at a time. */
export default defineConfig(base, {
  testDir: "android",
  workers: 1,
  use: { ...base.use, screenshot: "off" },
  fullyParallel: false,
  retries: 0,
  timeout: 240_000,
});
