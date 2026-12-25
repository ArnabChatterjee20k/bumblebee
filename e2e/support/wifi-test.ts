import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type Browser, chromium, firefox } from "@playwright/test";
import { thisComputer } from "./bumblebee";
import { test as base, COMPUTER, expect } from "./test";
import { Wifi, whyNoWifi } from "./wifi";

export { COMPUTER, expect };

interface WifiOptions {
  /** Of each device, in each direction. */
  megabits: number;
  /** Phones reach the computer but not each other. */
  guestWifi: boolean;
}

interface WifiFixtures {
  wifi: Wifi;
  /** Where the browsers put what they download. */
  downloads: string;
}

export const missing = whyNoWifi();
/** The phone that sends can run Firefox, to see that different browsers understand each other. */
export const phoneIsFirefox = process.env.WIFI_PHONE === "firefox";
const PHONE = "Anna’s phone";

/** The computer and every phone are separate browser programs, each on its own network address. */
export const test = base.extend<WifiOptions & WifiFixtures>({
  megabits: [100, { option: true }],
  guestWifi: [false, { option: true }],
  // Desktop Chrome, which plays the phone here, opens no file chooser in windows below 400 pixels.
  phoneScreen: { width: 412, height: 839 },

  wifi: async ({ megabits, guestWifi, scratch }, use) => {
    // In CI, skipped tests would look like passed ones.
    if (missing && process.env.CI) throw new Error(`No simulated Wi-Fi: ${missing}`);
    test.skip(missing !== null, missing ?? "");
    const wifi = new Wifi(megabits, guestWifi, scratch);
    try {
      await use(wifi);
    } finally {
      wifi.remove();
    }
  },

  downloads: async ({ scratch }, use) => {
    const folder = join(scratch, "downloads");
    await mkdir(folder);
    await use(folder);
  },

  host: async ({ wifi }, use) => {
    const computer = wifi.device(COMPUTER, "computer");
    await use({
      program: computer.startScript(thisComputer().program),
      address: computer.address,
    });
  },

  browserOf: async ({ wifi, downloads }, use) => {
    const browsers: Browser[] = [];
    await use(async (name) => {
      const device = wifi.device(name, name === COMPUTER ? "computer" : "phone");
      // No switches for the network or for security: real phones don't have them either.
      const kind = phoneIsFirefox && name === PHONE ? firefox : chromium;
      const browser = await kind.launch({
        executablePath: device.startScript(kind.executablePath()),
        env: browserEnv(),
        downloadsPath: downloads,
      });
      browsers.push(browser);
      return browser;
    });
    await Promise.all(browsers.map((browser) => browser.close()));
  },
});

/**
 * Without this computer's proxy, which these networks can't reach, and without the folder of the
 * person who used sudo, with which Firefox refuses to start.
 */
export function browserEnv(): Record<string, string> {
  const env: Record<string, string> = { LC_ALL: "C.UTF-8" };
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !/_proxy$|^XDG_RUNTIME_DIR$/i.test(name) && name !== "LC_ALL")
      env[name] = value;
  }
  return env;
}
