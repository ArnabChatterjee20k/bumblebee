import type { Device } from "../support/device";
import { CHUNK, contentsOf, hashFile, MIB, makeFile } from "../support/files";
import { COMPUTER, PIN } from "../support/test";
import { wait } from "./phone";
import { expect, test } from "./test";

const FILM = 10 * CHUNK;
/** The film would take a minute, so 20 seconds away are in the middle of it. */
const SLOW = 1_400_000;
const AWAY = 20_000;
/** For everything that isn't the film: polls, the page, headers. */
const EXTRA = MIB;

/**
 * Now and then the emulator's network loses a connection. The page connects again and sends what is
 * missing, but what was sent in vain has used up what the test lets through.
 */
async function standsStillAt30(laptop: Device, phone: Device): Promise<void> {
  const progress = () => phone.progress("film.mp4");
  await expect(async () => {
    try {
      await expect.poll(progress, { timeout: 35_000 }).toBe(30);
    } catch (error) {
      const there = ((await progress()) / 100) * FILM;
      console.log(`Connected again with ${there / MIB} MiB there`);
      await laptop.stallDirectAfter(3.5 * CHUNK - there);
      throw error;
    }
  }).toPass({ timeout: 110_000 });
}

// Android cuts Chrome's network soon after the page is out of sight. Only Chrome's own downloads go on
// then; everything else has to continue when the person is back (#151).
for (const how of ["screen off", "another app"] as const) {
  test(`an upload goes on after 20 seconds with ${how}`, async ({
    android,
    road,
    saveDir,
    scratch,
  }) => {
    const film = await makeFile(scratch, "film.mp4", FILM);
    await android.adb("push", film, "/sdcard/Download/");
    const cookies = await android.device.page.context().cookies(road.address);
    const cookie = cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
    const stored = async (): Promise<number> => {
      const answer = await fetch(`${road.address}/api/state`, { headers: { cookie } });
      return (await answer.json()).transfers[0]?.received ?? 0;
    };
    road.bytesPerSecond = SLOW;
    await android.chooseFiles(["film.mp4"]);
    await expect.poll(stored).toBeGreaterThanOrEqual(2 * CHUNK);
    const left = await stored();
    await android.away(how, () => wait(AWAY));
    const back = await stored();
    const sentBefore = road.up;
    console.log(`${how}: ${left / MIB} MiB there when leaving, ${back / MIB} when back`);
    expect(back).toBeLessThan(FILM);
    await expect(android.device.transfer("film.mp4")).toContainText("It stood still while");
    road.bytesPerSecond = Number.POSITIVE_INFINITY;

    await expect(android.device.transfer("film.mp4")).toContainText(`Saved on ${COMPUTER}`, {
      timeout: 90_000,
    });
    // Chrome may have cut the piece that was on its way, and that one is sent again.
    expect(road.up - sentBefore).toBeLessThan(FILM - back + CHUNK + EXTRA);
    expect(await contentsOf(saveDir)).toEqual({ "film.mp4": await hashFile(film) });
  });

  test(`a download goes on after 20 seconds with ${how}`, async ({
    android,
    pc,
    road,
    scratch,
  }) => {
    const film = await makeFile(scratch, "film.mp4", FILM);
    await pc.sendTo("Anna’s phone", "Through a computer");
    await pc.chooseFiles(film);
    const card = android.device.transfer("film.mp4");
    const link = card.getByRole("link", { name: "Download", exact: true });
    await expect(link).toBeVisible();
    road.bytesPerSecond = SLOW;
    const before = road.down;
    await link.click();
    await expect.poll(() => road.down - before).toBeGreaterThan(2 * CHUNK);
    const left = road.down - before;
    await android.away(how, () => wait(AWAY));
    const back = road.down - before;
    console.log(`${how}: ${left / MIB} MiB there when leaving, ${back / MIB} when back`);
    expect(back).toBeLessThan(FILM);
    road.bytesPerSecond = Number.POSITIVE_INFINITY;

    expect(await android.hashDownload("film.mp4", 90_000)).toBe(await hashFile(film));
    // Chrome fetches three parts side by side and gets a little of the next one with each.
    expect(road.down - before).toBeLessThan(FILM + 2 * CHUNK);
  });

  test(`a direct transfer goes on after 20 seconds with ${how}`, async ({
    bare,
    server,
    newDevice,
    scratch,
  }) => {
    await bare.pair(server.address, PIN);
    const laptop = await newDevice("computer", "Ravi’s laptop");
    await laptop.pair(server.address, PIN);
    const film = await makeFile(scratch, "film.mp4", FILM);
    await laptop.sendTo("Anna’s phone", "Directly");
    await laptop.stallDirectAfter(3.5 * CHUNK);
    await laptop.chooseFiles(film);
    const card = bare.device.transfer("film.mp4");
    await card.getByRole("button", { name: "Accept", exact: true }).click();
    await standsStillAt30(laptop, bare.device);
    await bare.away(how, () => wait(AWAY));
    const before = await laptop.sentDirectly();
    await laptop.letDirectGoOn();

    expect(await bare.hashDownload("film.mp4", 90_000)).toBe(await hashFile(film));
    await expect(laptop.transfer("film.mp4")).toContainText("Everything arrived at Anna’s phone");
    // Only the rest, also when the emulator lost a connection once more after coming back.
    const sinceBack = (await laptop.sentDirectly()) - before;
    const sent = Math.min(sinceBack, await laptop.sentSinceConnected());
    expect(sent).toBeLessThan(FILM - 3 * CHUNK + EXTRA);
  });
}
