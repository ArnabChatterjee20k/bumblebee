import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test as base, expect, PIN } from "../support/test";
import { AndroidPhone } from "./phone";
import { Road } from "./road";

interface Fixtures {
  /** Between the phone and the computer. */
  road: Road;
  /** A phone with an empty Chrome. */
  bare: AndroidPhone;
  /** The same, connected to the computer. */
  android: AndroidPhone;
}

const QUIET = ["window_animation_scale", "transition_animation_scale", "animator_duration_scale"];

export const test = base.extend<Fixtures>({
  road: async ({ server }, use) => {
    const road = await Road.to(server.port);
    await use(road);
    road.close();
  },

  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the names of the fixtures here.
  bare: async ({}, use, info) => {
    const phone = await AndroidPhone.find();
    // Everything below deletes files and Chrome's data. Never do that to somebody's own phone.
    if ((await phone.shell("getprop ro.boot.qemu")) !== "1") {
      throw new Error("These tests empty the phone first, so they only run on an emulator.");
    }
    for (const scale of QUIET) await phone.shell(`settings put global ${scale} 0`);
    await phone.shell("svc power stayon false; settings put system screen_off_timeout 1800000");
    await phone.shell("rm -rf /sdcard/Download/* /sdcard/Pictures/*");
    await phone.wake();
    await phone.adb("logcat", "-c");
    await phone.openChrome("Anna’s phone");
    await use(phone);
    if (info.status !== info.expectedStatus) {
      const folder = info.outputPath();
      await mkdir(folder, { recursive: true });
      await phone.screenshot(folder, "phone");
      const page = await phone.pageText().catch((error) => String(error));
      console.log(`--- The page\n${page}`);
      const text = await phone.readScreen().catch((error) => String(error));
      console.log(`--- On the phone's screen\n${text}`);
      await writeFile(join(folder, "logcat.txt"), await phone.adb("logcat", "-d"));
    }
    await phone.disconnect();
    // Chrome writes this about every download over http.
    const problems = phone.problems.filter((text) => !text.includes("over an insecure connection"));
    expect(problems, "problems on the page").toEqual([]);
  },

  android: async ({ bare, road }, use) => {
    await bare.pair(road.address, PIN);
    await use(bare);
  },
});

export { expect };
