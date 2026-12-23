import { defineConfig } from "@playwright/test";
import base from "./playwright.config";

/** The tests for the Android emulator that `adb` reaches. There is one, so one test at a time. */
export default defineConfig(base, {
  testDir: "android",
  workers: 1,
  fullyParallel: false,
  // Once more would take minutes and still count as failed.
  retries: 0,
  timeout: 240_000,
  // The tests take one of the whole phone instead.
  use: { ...base.use, screenshot: "off" },
});
