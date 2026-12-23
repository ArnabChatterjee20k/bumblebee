import { CHUNK, contentsOf, hashFile, MIB, makeFile } from "../support/files";
import { COMPUTER } from "../support/test";
import { wait } from "./phone";
import { expect, test } from "./test";

const FILM = 10 * CHUNK;
/** The film takes about a minute, so 20 seconds away are in the middle of it. */
const SLOW = 1_400_000;
const AWAY = 20_000;
/** For everything that isn't the film: polls, the page, headers. */
const EXTRA = MIB;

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

    await expect(android.device.transfer("film.mp4")).toContainText(`Saved on ${COMPUTER}`, {
      timeout: 90_000,
    });
    console.log(`up ${road.up} in all, ${road.up - sentBefore} after coming back`);
    expect(road.up - sentBefore).toBeLessThan(FILM - back + EXTRA);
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

    expect(await android.hashDownload("film.mp4", 90_000)).toBe(await hashFile(film));
    expect(road.down - before).toBeLessThan(FILM + EXTRA);
  });
}
