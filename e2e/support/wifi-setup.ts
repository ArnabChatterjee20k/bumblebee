import { removeAbandoned, whyNoWifi } from "./wifi";

/** Runs once before all tests on the simulated Wi-Fi. */
export default function setUp(): void {
  const missing = whyNoWifi();
  if (!missing) removeAbandoned();
  else console.log(`\nSkipping the tests on a simulated Wi-Fi: ${missing}.\n`);
}
