import { CHUNK, makeFile } from "../support/files";
import { wait } from "./phone";
import { expect, test } from "./test";

test("the screen stays on while the phone sends, and turns off afterwards", async ({
  android,
  road,
  scratch,
}) => {
  const film = await makeFile(scratch, "film.mp4", 10 * CHUNK);
  await android.adb("push", film, "/sdcard/Download/");
  const wakefulness = () => android.shell("dumpsys power | grep -m1 mWakefulness=");
  // A minute for the whole film.
  road.bytesPerSecond = 1_400_000;
  await android.chooseFiles(["film.mp4"]);
  await expect(android.device.transfer("film.mp4")).toContainText("Keep the screen on");
  await android.shell("settings put system screen_off_timeout 15000");
  // Being connected could keep Chrome awake.
  await android.disconnect();
  await wait(35_000);
  expect(await wakefulness()).toContain("Awake");
  road.bytesPerSecond = Number.POSITIVE_INFINITY;
  await expect.poll(wakefulness, { timeout: 60_000 }).toMatch(/Asleep|Dozing/);
});
