import { removeAbandoned, whyNoWifi } from "./wifi";

/** Runs once before all tests on the simulated Wi-Fi. */
export default function setUp(): void {
  const missing = whyNoWifi();
  if (!missing) removeAbandoned();
  // In CI, skipped tests would look like passed ones.
  else if (process.env.CI) throw new Error(`No simulated Wi-Fi: ${missing}`);
  else console.log(`\nSkipping the tests on a simulated Wi-Fi: ${missing}.\n`);
}
