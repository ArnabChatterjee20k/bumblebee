import { CHUNK, contentsOf, hashFile, makeFile } from "../support/files";
import { COMPUTER, PIN } from "../support/test";
import type { AndroidPhone } from "./phone";
import { wait } from "./phone";
import { expect, test } from "./test";

const state = (phone: AndroidPhone) => phone.shell("dumpsys power | grep mWakefulness=");
const held = (phone: AndroidPhone) =>
  phone.shell("dumpsys window | grep mHoldScreenWindow | head -1");

async function goesOff(phone: AndroidPhone) {
  await expect.poll(() => state(phone), { timeout: 45_000 }).toMatch(/Asleep|Dozing/);
}

test("stays: upload", async ({ android, road, saveDir, scratch }) => {
  const film = await makeFile(scratch, "film.mp4", 10 * CHUNK);
  await android.adb("push", film, "/sdcard/Download/");
  road.bytesPerSecond = 1_400_000;
  await android.chooseFiles(["film.mp4"]);
  await expect.poll(() => road.up).toBeGreaterThan(CHUNK / 2);
  console.log(await android.pageText());
  await android.shell("settings put system screen_off_timeout 15000");
  await android.disconnect();
  await wait(43_000);
  console.log(`RESULT upload: ${await state(android)} ${await held(android)} up ${road.up}`);
  expect.soft(await state(android)).toContain("Awake");
  road.bytesPerSecond = Number.POSITIVE_INFINITY;
  await expect
    .poll(() => contentsOf(saveDir), { timeout: 60_000 })
    .toEqual({ "film.mp4": await hashFile(film) });
  await goesOff(android);
  console.log(`RESULT upload finished: ${await state(android)} ${await held(android)}`);
  await android.wake();
});

test("stays: direct", async ({ bare, server, newDevice, scratch }) => {
  await bare.pair(server.address, PIN);
  const laptop = await newDevice("computer", "Ravi’s laptop");
  await laptop.pair(server.address, PIN);
  const film = await makeFile(scratch, "film.mp4", 10 * CHUNK);
  await laptop.sendTo("Anna’s phone", "Directly");
  await laptop.stallDirectAfter(3.5 * CHUNK);
  await laptop.chooseFiles(film);
  const card = bare.device.transfer("film.mp4");
  await card.getByRole("button", { name: "Accept", exact: true }).click();
  await expect.poll(() => bare.device.progress("film.mp4"), { timeout: 60_000 }).toBe(30);
  console.log(await bare.pageText());
  await bare.shell("settings put system screen_off_timeout 15000");
  await bare.disconnect();
  await wait(43_000);
  console.log(`RESULT direct: ${await state(bare)} ${await held(bare)}`);
  expect.soft(await state(bare)).toContain("Awake");
  await laptop.letDirectGoOn();
  expect(await bare.hashDownload("film.mp4", 90_000)).toBe(await hashFile(film));
  await goesOff(bare);
  console.log(`RESULT direct finished: ${await state(bare)} ${await held(bare)}`);
  await bare.wake();
});

test("stays: another photo with the same name", async ({ bare, server, newDevice, scratch }) => {
  await bare.pair(server.address, PIN);
  const laptop = await newDevice("computer", "Ravi’s laptop");
  await laptop.pair(server.address, PIN);
  for (const way of ["Directly", "Through a computer"] as const) {
    await laptop.sendTo("Anna’s phone", way);
    for (const size of [40_000, 50_000]) {
      const photo = await makeFile(scratch, `${way[0]}.jpg`, size);
      await laptop.chooseFiles(photo);
      const card = bare.device.transfer(`${way[0]}.jpg`).first();
      if (way === "Directly")
        await card.getByRole("button", { name: "Accept", exact: true }).click();
      else await card.getByRole("link", { name: "Download", exact: true }).first().click();
      await wait(5000);
      console.log(
        `RESULT ${way} ${size}: ${JSON.stringify(await bare.device.page.getByRole("listitem").allInnerTexts())}\n${await bare.readScreen()}\n${await bare.shell("ls -la /sdcard/Download")}`,
      );
    }
  }
  console.log(COMPUTER);
});
