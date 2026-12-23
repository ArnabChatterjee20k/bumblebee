import type { Device } from "../support/device";
import { CHUNK, hashFile, makeFile } from "../support/files";
import { expect, test } from "../support/test";

test.use({ connectionLossExpected: true });

/** More than the sender may have on its way without an answer. */
const PIECES = 16;
const SIZE = PIECES * CHUNK;
const ARRIVED = 3 * CHUNK;
const FILM = "film.mp4";
/** Headers around the pieces. */
const OVERHEAD = 0.01 * SIZE;

/** Starts a transfer that stands still when a part of it has arrived. */
async function sendPart(from: Device, to: Device, film: string): Promise<void> {
  await from.stallDirectAfter(ARRIVED + CHUNK / 2);
  await from.sendTo(to.name, "Directly");
  await from.chooseFiles(film);
  await to.transfer(FILM).getByRole("button", { name: "Accept" }).click();
  const percent = Math.floor((ARRIVED / SIZE) * 100);
  await expect.poll(() => to.progress(FILM)).toBe(percent);
}

test("either side can pause a direct transfer", async ({ phone, otherPhone, scratch }) => {
  const film = await makeFile(scratch, FILM, SIZE);
  await sendPart(phone, otherPhone, film);
  const [sent, received] = [phone.transfer(FILM), otherPhone.transfer(FILM)];
  await sent.getByRole("button", { name: "Pause" }).click();
  await expect(sent).toContainText("Paused");
  await expect(received).toContainText("Paused");
  await received.getByRole("button", { name: "Resume" }).click();
  await expect(sent).toContainText("Sending.");

  await received.getByRole("button", { name: "Pause" }).click();
  await expect(sent).toContainText("Paused");
  const before = await phone.sentDirectly();
  await phone.letDirectGoOn();
  // What was on its way still arrives, but nothing new follows.
  await expect.poll(() => otherPhone.progress(FILM)).toBeGreaterThan(40);
  expect(await phone.sentDirectly()).toBe(before);
  await expect(received).toContainText("Paused");

  const download = await otherPhone.download(received.getByRole("button", { name: "Resume" }));
  expect(await hashFile(download.path)).toBe(await hashFile(film));
  await expect(sent).toContainText("Ravi’s phone has it");
});

test("a direct transfer goes on by itself after the receiver was offline", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  // Browsers take a while to notice that the other side is gone.
  test.slow();
  const film = await makeFile(scratch, FILM, SIZE);
  await otherPhone.slowDown(30_000_000);
  await sendPart(phone, otherPhone, film);
  const downloading = otherPhone.page.waitForEvent("download", { timeout: 90_000 });
  await otherPhone.goOffline();
  await expect(phone.transfer(FILM)).toContainText("Connection lost. Trying again…");
  await expect(otherPhone.transfer(FILM)).toContainText("Connection lost. Trying again…");
  const before = await phone.sentDirectly();
  await phone.letDirectGoOn();
  await otherPhone.goOnline();

  expect(await hashFile(await (await downloading).path())).toBe(await hashFile(film));
  await expect(phone.transfer(FILM)).toContainText("Ravi’s phone has it");
  // What is stored on the phone is not sent again.
  expect((await phone.sentDirectly()) - before).toBeLessThan(SIZE - ARRIVED + OVERHEAD);
});

test("a direct transfer continues after the receiver reloaded the page", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const film = await makeFile(scratch, FILM, SIZE);
  await sendPart(phone, otherPhone, film);
  await otherPhone.page.reload();
  await expect(otherPhone.transfer(FILM)).toContainText("wants to send you");
  const before = await phone.sentDirectly();
  await phone.letDirectGoOn();
  const download = await otherPhone.accept(FILM);
  expect(await hashFile(download.path)).toBe(await hashFile(film));
  expect((await phone.sentDirectly()) - before).toBeLessThan(SIZE - ARRIVED + OVERHEAD);
});

test("a direct transfer continues when the sender chooses the same file after a reload", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const film = await makeFile(scratch, FILM, SIZE);
  await sendPart(phone, otherPhone, film);
  await phone.page.reload();
  await expect(otherPhone.transfer(FILM)).toContainText("they can choose the same files again");
  await phone.sendTo(otherPhone.name, "Directly");
  await phone.chooseFiles(film);
  const download = await otherPhone.accept(FILM);
  expect(await hashFile(download.path)).toBe(await hashFile(film));
  await expect(otherPhone.transfer(FILM)).toHaveCount(1);
  expect(await phone.sentDirectly()).toBeLessThan(SIZE - ARRIVED + OVERHEAD);
});

test("a sender who reloaded the page is told how to go on", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const film = await makeFile(scratch, FILM, SIZE);
  await sendPart(phone, otherPhone, film);
  await phone.page.reload();
  const sent = phone.transfer(FILM);
  await expect(sent).toContainText("Not finished. Choose the same files again to continue.");
  await phone.chooseFiles(await makeFile(scratch, "other.mp4", 1000), "Choose the same files");
  await expect(sent).toContainText("Those are different files.");
  await phone.chooseFiles(film, "Choose the same files");
  // The other person learns that it is not a new file.
  await expect(otherPhone.transfer(FILM)).toContainText("18% of it is here already.");
  const download = await otherPhone.accept(FILM);
  expect(await hashFile(download.path)).toBe(await hashFile(film));
  await expect(sent).toHaveCount(1);
  await expect(sent).toContainText("Ravi’s phone has it");
  expect(await phone.sentDirectly()).toBeLessThan(SIZE - ARRIVED + OVERHEAD);

  await phone.page.reload();
  await phone.isReady();
  await expect(sent).toHaveCount(0);
});
