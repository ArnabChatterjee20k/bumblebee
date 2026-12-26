import { countStored, type Device } from "../support/device";
import { CHUNK, contentsOf, hashFile, makeFile, whileRenamed } from "../support/files";
import type { WifiDevice } from "../support/wifi";
import { COMPUTER, expect, test } from "../support/wifi-test";

test.use({ connectionLossExpected: true });

const PIECES = 12;
const SIZE = PIECES * CHUNK;
const FILM = "film.mp4";
/** Headers and repeated packets. Less than what has arrived before each cut. */
const OVERHEAD = 1.5 * CHUNK;

/** Long enough for every program to notice. */
async function loseWifi(device: WifiDevice, page: Device["page"]): Promise<void> {
  device.disconnect();
  await page.waitForTimeout(4000);
}

test("an upload goes on by itself after the phone lost the Wi-Fi", async ({
  wifi,
  phone,
  saveDir,
  scratch,
}) => {
  const film = await makeFile(scratch, FILM, SIZE);
  const stored = countStored(phone);
  await phone.chooseFiles(film);
  await expect.poll(stored, { intervals: [20] }).toBeGreaterThanOrEqual(3);
  const link = wifi.device(phone.name, "phone");
  await loseWifi(link, phone.page);
  const before = stored();
  expect(before).toBeLessThan(PIECES - 1);
  const card = phone.transfer(FILM);
  // When the browser doesn't notice, the page does after 30 seconds without progress.
  await expect(card).toContainText("Sending goes on by itself.", { timeout: 45_000 });
  expect(await contentsOf(saveDir)).toEqual({});

  const { sent } = link.traffic();
  link.connect();
  await expect(card).toContainText(`Saved on ${COMPUTER}`, { timeout: 60_000 });
  expect(link.traffic().sent - sent).toBeLessThan((PIECES - before) * CHUNK + OVERHEAD);
  expect(stored()).toBeLessThanOrEqual(PIECES);
  expect(await contentsOf(saveDir)).toEqual({ [FILM]: await hashFile(film) });
});

test("Resume in the browser fetches only the rest of a download", async ({
  wifi,
  pc,
  otherPhone,
  downloads,
  scratch,
}) => {
  const film = await makeFile(scratch, FILM, SIZE);
  pc.sendTo(otherPhone.name, "Through a computer");
  await pc.chooseFiles(film);
  const link = wifi.device(otherPhone.name, "phone");
  const start = link.traffic().received;
  const { page } = otherPhone;
  const downloading = page.waitForEvent("download");
  await otherPhone.transfer(FILM).getByRole("link", { name: "Download", exact: true }).click();
  const download = await downloading;
  await expect
    .poll(() => link.traffic().received - start, { intervals: [20] })
    .toBeGreaterThan(SIZE / 3);
  link.disconnect();
  link.endConnections();
  // Playwright's word for every download that stops. It doesn't follow it from here on.
  expect(await download.failure()).toBe("canceled");
  const { received } = link.traffic();
  const left = SIZE - (received - start);
  expect(left).toBeGreaterThan(CHUNK);
  link.connect();

  // Chrome doesn't go on by itself, so the person does it in its list of downloads.
  const list = await page.context().newPage();
  await list.goto("chrome://downloads");
  await list.getByRole("button", { name: "More actions" }).click();
  await list.getByRole("menuitem", { name: "Resume" }).click();
  const hash = await hashFile(film);
  await expect
    .poll(async () => Object.values(await contentsOf(downloads).catch(whileRenamed)), {
      timeout: 60_000,
    })
    .toEqual([hash]);
  expect(link.traffic().received - received).toBeLessThan(left + OVERHEAD);
});

for (const lost of ["sender", "receiver"] as const) {
  test(`a direct transfer goes on by itself after the ${lost} lost the Wi-Fi`, async ({
    wifi,
    phone,
    otherPhone,
    scratch,
  }) => {
    const film = await makeFile(scratch, FILM, SIZE);
    phone.sendTo(otherPhone.name, "Directly");
    await phone.chooseFiles(film);
    const downloading = otherPhone.page.waitForEvent("download", { timeout: 100_000 });
    await otherPhone.transfer(FILM).getByRole("button", { name: "Accept", exact: true }).click();
    await expect
      .poll(() => otherPhone.progress(FILM), { intervals: [20] })
      .toBeGreaterThanOrEqual(30);
    const link = wifi.device(lost === "sender" ? phone.name : otherPhone.name, "phone");
    await loseWifi(link, phone.page);
    for (const device of [phone, otherPhone]) {
      await expect(device.transfer(FILM)).toContainText("Connection lost. Trying again…");
    }
    const arrived = (await otherPhone.progress(FILM)) / 100;
    expect(arrived).toBeLessThan(0.9);

    const receiver = wifi.device(otherPhone.name, "phone");
    const { received } = receiver.traffic();
    link.connect();
    expect(await hashFile(await (await downloading).path())).toBe(await hashFile(film));
    await expect(phone.transfer(FILM)).toContainText(`Everything arrived at ${otherPhone.name}`);
    const again = receiver.traffic().received - received;
    expect(again).toBeLessThan((1 - arrived) * SIZE + OVERHEAD);
  });
}
