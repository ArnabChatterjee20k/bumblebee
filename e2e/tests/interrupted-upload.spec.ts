import { once } from "node:events";
import { rename } from "node:fs/promises";
import { type AddressInfo, connect, createServer } from "node:net";
import { join } from "node:path";
import { networkAddress } from "../support/bumblebee";
import { countStored } from "../support/device";

import {
  CHUNK,
  contentsOf,
  hashFile,
  inFolder,
  makeFile,
  makeFiles,
  unzip,
} from "../support/files";
import { COMPUTER, expect, PIN, serveArgs, test } from "../support/test";

test.use({ connectionLossExpected: true });

const PIECES = 10;
const SLOW = 12_000_000;

/** Waits until the computer has some pieces while others are still on their way. */
async function isHalfWay(stored: () => number): Promise<number> {
  await expect.poll(stored, { intervals: [20] }).toBeGreaterThanOrEqual(3);
  expect(stored()).toBeLessThan(PIECES - 1);
  return stored();
}

test("pause stops sending and resume goes on", async ({ phone, saveDir, scratch }) => {
  const film = await makeFile(scratch, "film.mp4", PIECES * CHUNK);
  const stored = countStored(phone);
  await phone.slowDown(SLOW);
  await phone.chooseFiles(film);
  await isHalfWay(stored);
  const card = phone.transfer("film.mp4");
  await card.getByRole("button", { name: "Pause" }).click();
  await expect(card).toContainText("Paused");
  const before = stored();
  await phone.goOnline();
  // Time in which the rest would have arrived: two polls of the page.
  await phone.page.waitForResponse(/\/api\/state$/);
  await phone.page.waitForResponse(/\/api\/state$/);
  expect(stored()).toBe(before);
  expect(await contentsOf(saveDir)).toEqual({});

  // A piece may have arrived although the pause cut off its answer, so the computer says what is left.
  const asked = phone.page.waitForResponse(/\/api\/transfers\/\w+$/);
  await card.getByRole("button", { name: "Resume" }).click();
  const { missing } = await (await asked).json();
  const left = missing.flatMap(([, pieces]: [number, number[]]) => pieces).length;
  expect(left).toBeGreaterThan(0);
  expect(left).toBeLessThanOrEqual(PIECES - before);
  await expect(card).toContainText(`Saved on ${COMPUTER}`);
  expect(stored() - before).toBe(left);
  expect(await contentsOf(saveDir)).toEqual({ "film.mp4": await hashFile(film) });
});

test("the computer says when a transfer stands still, and why", async ({ pc, phone, scratch }) => {
  test.slow();
  const film = await makeFile(scratch, "film.mp4", PIECES * CHUNK);
  const stored = countStored(phone);
  await phone.slowDown(SLOW);
  await phone.chooseFiles(film);
  const card = pc.transfer("film.mp4");
  await expect(card).toContainText("On its way…");
  await isHalfWay(stored);
  const sent = phone.transfer("film.mp4");
  await sent.getByRole("button", { name: "Pause" }).click();
  await expect(card).toContainText(`Paused. To go on, continue it on ${phone.name}.`);
  await sent.getByRole("button", { name: "Resume" }).click();
  await expect(card).toContainText("On its way…");
  await sent.getByRole("button", { name: "Pause" }).click();
  await phone.leave();
  await expect(card).toContainText(`${phone.name} is not here right now.`, { timeout: 40_000 });
});

test("who was receiving reads what to do when a file is gone before the page saw it arrive", async ({
  pc,
  phone,
  otherPhone,
  saveDir,
  scratch,
}) => {
  test.slow();
  const film = await makeFile(scratch, "film.mp4", PIECES * CHUNK);
  await phone.slowDown(SLOW);
  phone.sendTo(otherPhone.name, "Through a computer");
  await phone.chooseFiles(film);
  const card = otherPhone.transfer("film.mp4");
  const text = `No longer on its way. If you still need it, ask ${phone.name} to send it again.`;
  await expect(card).toContainText("On its way…");
  await phone.transfer("film.mp4").getByRole("button", { name: "Cancel" }).click();
  await phone.page.getByRole("button", { name: "Stop sending?" }).click();
  await expect(card).toContainText(text);

  // The old entry makes room when the same is sent again.
  await phone.chooseFiles(film);
  await expect(card).toContainText("On its way…");
  await expect(card).toHaveCount(1);
  // The sender is removed.
  const row = (await pc.openSettings()).getByRole("listitem", { name: phone.name });
  await row.getByRole("button", { name: "Forget" }).click();
  await row.getByRole("button", { name: "Forget it?" }).click();
  await expect(card).toContainText(text);
  await card.getByRole("button", { name: "Remove from list" }).click();
  await expect(card).toHaveCount(0);
  await pc.page.keyboard.press("Escape");

  await otherPhone.slowDown(SLOW);
  otherPhone.sendTo(COMPUTER);
  await otherPhone.chooseFiles(film);
  const onPc = pc.transfer("film.mp4");
  await expect(onPc).toContainText("On its way…");
  const sent = otherPhone.transfer("film.mp4");
  await sent.getByRole("button", { name: "Cancel" }).click();
  await sent.getByRole("button", { name: "Stop sending?" }).click();
  await expect(onPc).toContainText(
    `No longer on its way. If anything was saved, it’s in ${saveDir}. If something is missing, ask ${otherPhone.name} to send it again.`,
  );

  // All of it arrives, and the sender tidies its list before the computer's page looks again.
  await otherPhone.chooseFiles(film);
  await expect(onPc).toContainText("On its way…");
  await pc.goOffline();
  await expect(sent).toContainText("Saved");
  await sent.getByRole("button", { name: "Remove from list" }).click();
  await expect(sent).toHaveCount(0);
  await pc.goOnline();
  await expect(onPc).toContainText(`Saved in ${saveDir}`);
  expect(await hashFile(join(saveDir, "film.mp4"))).toBe(await hashFile(film));
});

test("nothing is called gone while bumblebee runs with another save folder", async ({
  server,
  start,
  phone,
  otherPhone,
  saveDir,
  scratch,
}) => {
  test.slow();
  await phone.slowDown(SLOW);
  phone.sendTo(otherPhone.name, "Through a computer");
  await phone.chooseFiles(await makeFile(scratch, "film.mp4", PIECES * CHUNK));
  await phone.transfer("film.mp4").getByRole("button", { name: "Pause" }).click();
  const card = otherPhone.transfer("film.mp4");
  await expect(card).toContainText("Paused.");
  const { port } = server;
  await server.kill();
  const other = await start("serve", ...serveArgs(join(scratch, "other"), port));
  await expect(otherPhone.page.getByText("Nothing here yet.")).toBeVisible();
  await other.kill();
  await start("serve", ...serveArgs(saveDir, port));
  await expect(card).toContainText("Paused.");
});

test("who stops receiving is not told about it", async ({ phone, otherPhone, scratch }) => {
  await phone.slowDown(SLOW);
  phone.sendTo(otherPhone.name, "Through a computer");
  await phone.chooseFiles(await makeFile(scratch, "film.mp4", PIECES * CHUNK));
  // Otherwise the next part is refused, and the browser reports that.
  await phone.transfer("film.mp4").getByRole("button", { name: "Pause" }).click();
  const card = otherPhone.transfer("film.mp4");
  await card.getByRole("button", { name: "Cancel" }).click();
  await otherPhone.page.getByRole("button", { name: "Stop receiving?" }).click();
  await expect(card).toHaveCount(0);
  // Long enough for the page to ask the computer again.
  await otherPhone.page.waitForTimeout(3000);
  await expect(card).toHaveCount(0);
});

test("after a reload, choosing the same files sends only the rest", async ({
  phone,
  saveDir,
  scratch,
}) => {
  const film = await makeFile(scratch, "film.mp4", PIECES * CHUNK);
  const wrong = await makeFile(scratch, "other.mp4", 1000);
  const stored = countStored(phone);
  await phone.slowDown(SLOW);
  await phone.chooseFiles(film);
  const before = await isHalfWay(stored);
  await phone.page.reload();
  await phone.goOnline();

  const card = phone.transfer("film.mp4");
  await expect(card).toContainText("Not finished. Choose the same files again to continue.");
  await phone.chooseAgain(wrong, "Choose the same files");
  await expect(card).toContainText("Those are different files.");
  const atReload = stored();
  await phone.chooseAgain(film, "Choose the same files");
  // For a moment there are two entries (#42).
  await expect(card.filter({ hasText: `Saved on ${COMPUTER}` })).toBeVisible();
  await expect(card).toHaveCount(1);
  expect(stored() - atReload).toBeLessThanOrEqual(PIECES - before);
  expect(await contentsOf(saveDir)).toEqual({ "film.mp4": await hashFile(film) });
});

test("after a reload, choosing the same folder sends only the rest", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const trip = join(scratch, "Goa trip");
  const sizes = Array.from({ length: PIECES }, (_, i) => [`day ${i}/boat.mp4`, CHUNK]);
  await makeFiles(trip, Object.fromEntries(sizes));
  const stored = countStored(phone);
  await phone.slowDown(SLOW);
  phone.sendTo(otherPhone.name, "Through a computer");
  await phone.chooseFolder(trip);
  const before = await isHalfWay(stored);
  await phone.page.reload();
  await phone.goOnline();

  const card = phone.transfer("Goa trip");
  await expect(card).toContainText("Not finished. Choose the same folder again to continue.");
  const atReload = stored();
  await phone.chooseAgain(trip, "Choose the same folder");
  await expect(card.filter({ hasText: "Sent." })).toBeVisible();
  await expect(card).toHaveCount(1);
  expect(stored() - atReload).toBeLessThanOrEqual(PIECES - before);
  const zip = await otherPhone.download(
    otherPhone.transfer("Goa trip").getByRole("link", { name: "Download all (.zip)" }),
  );
  expect(await unzip(zip.path, scratch)).toEqual(inFolder("Goa trip", await contentsOf(trip)));
});

test("sending goes on by itself when the phone is back on the network", async ({
  phone,
  saveDir,
  scratch,
}) => {
  const film = await makeFile(scratch, "film.mp4", PIECES * CHUNK);
  const stored = countStored(phone);
  await phone.slowDown(SLOW);
  await phone.chooseFiles(film);
  const before = await isHalfWay(stored);
  await phone.goOffline();
  const card = phone.transfer("film.mp4");
  await expect(card).toContainText("Sending goes on by itself.");
  await expect(phone.page.getByText(`Can’t reach ${COMPUTER}. Trying again…`)).toBeVisible();

  await phone.goOnline();
  await expect(card).toContainText(`Saved on ${COMPUTER}`);
  await expect(phone.page.getByText("Can’t reach")).toHaveCount(0);
  expect(stored() - before).toBeLessThanOrEqual(PIECES - before);
  expect(await contentsOf(saveDir)).toEqual({ "film.mp4": await hashFile(film) });
});

test("sending goes on by itself after the computer lost power", async ({
  server,
  start,
  phone,
  saveDir,
  scratch,
}) => {
  const film = await makeFile(scratch, "film.mp4", PIECES * CHUNK);
  const stored = countStored(phone);
  await phone.slowDown(SLOW);
  await phone.chooseFiles(film);
  const before = await isHalfWay(stored);
  const { port } = server;
  await server.kill();
  const card = phone.transfer("film.mp4");
  await expect(card).toContainText("Sending goes on by itself.");
  // Nothing half-finished looks like the real file.
  expect(await contentsOf(saveDir)).toEqual({});

  await phone.goOnline();
  const atRestart = stored();
  await start("serve", ...serveArgs(saveDir, port));
  await expect(card).toContainText(`Saved on ${COMPUTER}`);
  expect(stored() - atRestart).toBeLessThanOrEqual(PIECES - before);
  expect(await contentsOf(saveDir)).toEqual({ "film.mp4": await hashFile(film) });
});

test("a folder is saved once the drive with the save folder is back", async ({
  pc,
  phone,
  saveDir,
  scratch,
}) => {
  const folder = join(scratch, "docs");
  await makeFiles(folder, { "a.txt": 5 });
  let asked = 0;
  phone.page.on("request", (request) => {
    if (/\/api\/transfers(\/[^/]+)?$/.test(request.url())) asked++;
  });
  const elsewhere = `${saveDir}-elsewhere`;
  let driveIsThere = true;
  // Not `times: 1`: a request of the page got lost once while Playwright stopped intercepting.
  await phone.page.route("**/chunks", async (route) => {
    if (driveIsThere) await rename(saveDir, elsewhere);
    driveIsThere = false;
    await route.continue();
  });
  await phone.chooseFolder(folder);
  const card = phone.transfer("docs");
  await expect(card).toContainText("can’t be reached. If it is on a drive, connect it again.");
  await expect(card).toContainText("Sending goes on by itself");
  const told = pc.page.getByText(`Can’t reach the save folder ${saveDir}`);
  await expect(told).toBeVisible();
  for (let i = 0; i < 2; i++) await phone.page.waitForResponse(/\/api\/state$/);
  expect(asked).toBeLessThan(15);

  await rename(elsewhere, saveDir);
  await expect(card).toContainText(`Saved on ${COMPUTER}`);
  await expect(told).toHaveCount(0);
  expect(await contentsOf(saveDir)).toEqual(inFolder("docs", await contentsOf(folder)));
});

test("a paused upload can be resumed after the phone was forgotten and connected again", async ({
  pc,
  phone,
  saveDir,
  scratch,
}) => {
  const film = await makeFile(scratch, "film.mp4", PIECES * CHUNK);
  const stored = countStored(phone);
  await phone.slowDown(SLOW);
  await phone.chooseFiles(film);
  await isHalfWay(stored);
  const card = phone.transfer("film.mp4");
  await card.getByRole("button", { name: "Pause" }).click();
  await phone.goOnline();
  await pc.forgetOther();
  await phone.page.getByLabel("PIN").fill(PIN);
  await phone.page.getByRole("button", { name: "Connect" }).click();
  await expect(card).toContainText("Paused");
  await card.getByRole("button", { name: "Resume" }).click();
  await expect(card).toContainText(`Saved on ${COMPUTER}`);
  expect(await contentsOf(saveDir)).toEqual({ "film.mp4": await hashFile(film) });
});

test("cancelling while the transfer begins leaves nothing behind", async ({ phone, scratch }) => {
  let answer = () => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await phone.page.route("**/api/transfers", async (route) => {
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await phone.chooseFiles(await makeFile(scratch, "a.txt", 5));
  const card = phone.transfer("a.txt");
  // The computer already lists it, but it is still one transfer.
  for (let i = 0; i < 2; i++) await phone.page.waitForResponse(/\/api\/state$/);
  await expect(card).toHaveCount(1, { timeout: 1000 });
  await card.getByRole("button", { name: "Cancel" }).click();
  await card.getByRole("button", { name: "Stop sending?" }).click();
  const deleted = phone.page.waitForResponse((r) => r.request().method() === "DELETE");
  answer();
  await deleted;
  await expect(phone.transfer("a.txt")).toHaveCount(0);
});

test("two folders dropped together continue when they are dropped again", async ({
  server,
  newDevice,
  saveDir,
  scratch,
}) => {
  const laptop = await newDevice("computer", "Ravi’s laptop");
  await laptop.pair(server.address, PIN);
  const folders = ["one", "two"].map((name) => join(scratch, name));
  const [one, two] = folders as [string, string];
  await makeFiles(one, { "a.bin": (PIECES / 2) * CHUNK });
  await makeFiles(two, { "b.bin": (PIECES / 2) * CHUNK });
  const stored = countStored(laptop);
  await laptop.slowDown(SLOW);
  await laptop.drop(folders);
  await isHalfWay(stored);
  await laptop.page.reload();
  await laptop.goOnline();
  const card = laptop.transfer("one and 1 more");
  await expect(card).toContainText("drop the same files and folders on this page again");
  await expect(card.getByRole("button", { name: /Choose the same/ })).toHaveCount(0);
  await laptop.drop(folders);
  await expect(card).toContainText(`Saved on ${COMPUTER}`);
  expect(stored()).toBeLessThanOrEqual(PIECES);
  expect(await contentsOf(saveDir)).toEqual({
    ...inFolder("one", await contentsOf(one)),
    ...inFolder("two", await contentsOf(two)),
  });
});

test("files that changed meanwhile are sent as new ones", async ({ phone, saveDir, scratch }) => {
  const film = await makeFile(scratch, "film.mp4", PIECES * CHUNK);
  const stored = countStored(phone);
  await phone.slowDown(SLOW);
  await phone.chooseFiles(film);
  await isHalfWay(stored);
  await phone.page.reload();
  await phone.goOnline();

  await makeFile(scratch, "film.mp4", CHUNK);
  await phone.chooseAgain(film, "Choose the same files");
  const card = phone.transfer("film.mp4");
  await expect(card).toContainText("“film.mp4” has changed since.");
  await card.getByRole("button", { name: "Send as new" }).click();
  await expect(card.filter({ hasText: `Saved on ${COMPUTER}` })).toBeVisible();
  await expect(card).toHaveCount(1);
  expect(await contentsOf(saveDir)).toEqual({ "film.mp4": await hashFile(film) });
});

test("a file without a date is never mixed with another of the same name and size", async ({
  phone,
  saveDir,
  scratch,
}) => {
  // Chrome says "now" when nobody knows when a file was changed.
  await phone.page.context().addInitScript(() => {
    Object.defineProperty(File.prototype, "lastModified", { get: () => Date.now() });
  });
  await phone.page.reload();
  const backup = await makeFile(scratch, "backup.db", PIECES * CHUNK);
  const stored = countStored(phone);
  await phone.slowDown(SLOW);
  await phone.chooseFiles(backup);
  await isHalfWay(stored);
  await phone.page.reload();
  await phone.goOnline();

  await makeFile(scratch, "backup.db", PIECES * CHUNK);
  await phone.chooseAgain(backup, "Choose the same files");
  const card = phone.transfer("backup.db");
  await expect(card.filter({ hasText: `Saved on ${COMPUTER}` })).toBeVisible();
  expect(await contentsOf(saveDir)).toEqual({ "backup.db": await hashFile(backup) });
});

test("what replaces an unfinished file is the only one in the list, also when the computer is slow", async ({
  phone,
  scratch,
}) => {
  const film = await makeFile(scratch, "film.mp4", PIECES * CHUNK);
  const stored = countStored(phone);
  await phone.slowDown(SLOW);
  await phone.chooseFiles(film);
  await isHalfWay(stored);
  // The connection is bad just after the reload, so the list of files comes only the second time.
  let asked = 0;
  await phone.page.route("**/files", (route) => {
    asked++;
    return asked === 1 ? route.abort() : route.continue();
  });
  await phone.page.reload();
  await phone.goOnline();
  await expect(phone.page.getByRole("button", { name: "Choose the same files" })).toBeEnabled();
  // Longer than the page waits before it draws again, so it shows what it knows meanwhile.
  await phone.page.route("**/api/transfers", async (route) => {
    const answer = await route.fetch();
    await phone.page.waitForTimeout(400);
    await route.fulfill({ response: answer });
  });
  // The page goes on with the list from before.
  await phone.page.route("**/api/state", (route) => route.abort());
  await makeFile(scratch, "film.mp4", PIECES * CHUNK);
  await phone.chooseAgain(film, "Choose the same files");
  const card = phone.transfer("film.mp4");
  await expect(card.filter({ hasText: `Saved on ${COMPUTER}` })).toBeVisible();
  expect(await card.count()).toBe(1);
  expect(asked).toBe(2);
});

test("a request that fails late says nothing once a newer one was answered", async ({
  phone,
  scratch,
}) => {
  const film = await makeFile(scratch, "film.mp4", PIECES * CHUNK);
  const stored = countStored(phone);
  await phone.slowDown(SLOW);
  await phone.chooseFiles(film);
  await isHalfWay(stored);
  let asked = 0;
  let failLate = () => {};
  await phone.page.route("**/files", (route) => {
    asked++;
    if (asked === 1) return route.abort();
    if (asked > 2) return route.continue();
    failLate = () => void route.abort();
  });
  await phone.page.reload();
  await phone.goOnline();
  const card = phone.transfer("film.mp4");
  const text = "Not finished. Choose the same files again to continue.";
  await expect(phone.page.getByRole("button", { name: "Choose the same files" })).toBeEnabled();
  await expect(card).toContainText(text);
  const failed = phone.page.waitForEvent("requestfailed", (request) =>
    request.url().endsWith("/files"),
  );
  failLate();
  await failed;
  // Two more states from the computer, after which it would still be there.
  await phone.page.waitForResponse(/\/api\/state$/);
  await phone.page.waitForResponse(/\/api\/state$/);
  await expect(card).toContainText(text);
});

test("a second tab says that the first one is sending", async ({ phone, server, scratch }) => {
  const film = await makeFile(scratch, "film.mp4", PIECES * CHUNK);
  const stored = countStored(phone);
  await phone.slowDown(SLOW);
  await phone.chooseFiles(film);
  await isHalfWay(stored);
  await phone.transfer("film.mp4").getByRole("button", { name: "Pause" }).click();

  const tab = await phone.page.context().newPage();
  await tab.goto(server.address);
  const card = tab.getByRole("listitem", { name: "film.mp4" });
  await expect(card).toContainText("Paused in another tab of this browser.");
  await expect(card.getByRole("button", { name: "Choose the same files" })).toHaveCount(0);
  await phone.transfer("film.mp4").getByRole("button", { name: "Resume" }).click();
  await expect(card).toContainText("Another tab of this browser is sending this.");
  await phone.leave();
  await expect(card).toContainText("Not finished. Choose the same files again to continue.");
});

test("stopping a file that is still arriving asks first", async ({ pc, phone, scratch }) => {
  const film = await makeFile(scratch, "film.mp4", PIECES * CHUNK);
  const stored = countStored(phone);
  await phone.slowDown(SLOW);
  await phone.chooseFiles(film);
  await isHalfWay(stored);
  await phone.transfer("film.mp4").getByRole("button", { name: "Pause" }).click();
  const card = pc.transfer("film.mp4");
  await expect(card.getByRole("button", { name: "Remove from list" })).toHaveCount(0);
  await card.getByRole("button", { name: "Cancel" }).click();
  await card.getByRole("button", { name: "Stop receiving?" }).click();
  await expect(card).toHaveCount(0);
});

test("a phone that was disconnected learns that its files wait", async ({ pc, phone, scratch }) => {
  const film = await makeFile(scratch, "film.mp4", PIECES * CHUNK);
  const stored = countStored(phone);
  await phone.slowDown(SLOW);
  await phone.chooseFiles(film);
  await isHalfWay(stored);
  await pc.forgetOther();
  const why = `You were disconnected from ${COMPUTER}. Connect again and “film.mp4” goes on.`;
  await expect(phone.page.getByText(why)).toBeVisible();
  await phone.goOnline();
  await phone.page.getByLabel("PIN").fill(PIN);
  await phone.page.getByRole("button", { name: "Connect" }).click();
  await expect(phone.transfer("film.mp4")).toContainText(`Saved on ${COMPUTER}`);
});

test("a phone that is sending goes on after it entered the PIN that is new", async ({
  start,
  saveDir,
  scratch,
  newDevice,
}) => {
  const args = ["--dir", saveDir, "--port", "0", "--name", COMPUTER, "--no-pin"];
  const server = await start("serve", ...args, "--no-qr", "--no-discovery");
  const pc = await newDevice("computer", COMPUTER);
  await pc.page.goto(server.ownerLink);
  await pc.isReady();
  const phone = await newDevice("phone", "Anna’s phone");
  await phone.page.goto(server.address);
  await phone.isReady();

  const film = await makeFile(scratch, "film.mp4", PIECES * CHUNK);
  const stored = countStored(phone);
  await phone.slowDown(SLOW);
  await phone.chooseFiles(film);
  await isHalfWay(stored);
  const setPin = async (pin: string) => {
    const headers = { "content-type": "application/json" };
    const answer = await fetch("/api/settings", {
      ...{ method: "PUT", headers },
      body: JSON.stringify({ pin }),
    });
    return answer.ok;
  };
  expect(await pc.page.evaluate(setPin, PIN)).toBe(true);
  const why = `${COMPUTER} asks for a PIN now. Enter it once and “film.mp4” goes on.`;
  await expect(phone.page.getByText(why)).toBeVisible();
  await phone.goOnline();
  await phone.page.getByLabel("PIN").fill(PIN);
  await phone.page.getByRole("button", { name: "Connect" }).click();
  await expect(phone.transfer("film.mp4")).toContainText(`Saved on ${COMPUTER}`);
  // It went on, instead of starting again.
  expect(stored()).toBeLessThan(PIECES + 3);
});

test("a phone is told to stay on, and that sending stood still while it was away", async ({
  phone,
  scratch,
}) => {
  test.slow();
  const film = await makeFile(scratch, "film.mp4", PIECES * CHUNK);
  const stored = countStored(phone);
  await phone.slowDown(SLOW);
  await phone.chooseFiles(film);
  const card = phone.transfer("film.mp4");
  await expect(card).toContainText("Keep the screen on and this page in front.");
  // It keeps the screen of an Android phone on. Over http nothing else can.
  const plays = () =>
    phone.page.evaluate(() => {
      const video = document.querySelector("video");
      return video !== null && !video.paused && video.currentTime > 0;
    });
  await expect.poll(plays).toBe(true);
  await isHalfWay(stored);

  const setHidden = (hidden: boolean) =>
    phone.page.evaluate((hidden) => {
      Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  // Android cuts the network of a page that is out of sight.
  await setHidden(true);
  await phone.goOffline();
  await phone.page.waitForTimeout(8000);
  await phone.slowDown(SLOW);
  await setHidden(false);
  await expect(card).toContainText(
    "It stood still while the screen was off or another app was open. It goes on now.",
  );
  await phone.goOnline();
  await expect(card).toContainText("Saved on", { timeout: 60_000 });
  await expect(phone.page.locator("video")).toHaveCount(0);
});

test("the screen of a phone may turn off when nothing has moved for two minutes", async ({
  phone,
  scratch,
}) => {
  test.slow();
  const { page } = phone;
  const stored = countStored(phone);
  await phone.slowDown(SLOW);
  await phone.chooseFiles(await makeFile(scratch, "film.mp4", PIECES * CHUNK));
  await isHalfWay(stored);
  const video = page.locator("video");
  await expect(video).toHaveCount(1);
  await phone.goOffline();
  await page.clock.install();
  await page.clock.fastForward(60_000);
  await page.waitForTimeout(2000);
  await expect(video).toHaveCount(1);
  // More than another minute, because the page's own clock starts anew here.
  await page.clock.fastForward(120_000);
  await expect(video).toHaveCount(0);
  await expect(phone.transfer("film.mp4").getByRole("button", { name: "Cancel" })).toBeVisible();

  await phone.slowDown(SLOW);
  await phone.transfer("film.mp4").getByRole("button", { name: "Try again" }).click();
  await expect(video).toHaveCount(1);
});

test.describe("on a phone that falls asleep", () => {
  // Otherwise a minute.
  test.use({ serverSettings: { BUMBLEBEE_MAX_PAUSE_SECONDS: "1" } });

  test("an upload goes on by itself after a pause in the middle", async ({
    server,
    newDevice,
    saveDir,
    scratch,
  }) => {
    // Passes everything on, until an upload stands still like that of a sleeping phone.
    let asleep = false;
    const between = createServer((phone) => {
      const computer = connect(server.port, networkAddress());
      let passed = 0;
      phone.on("data", (data) => {
        computer.write(data);
        passed += data.length;
        if (!asleep && passed > CHUNK / 2) {
          asleep = true;
          phone.pause();
        }
      });
      computer.pipe(phone);
      for (const [one, other] of [
        [phone, computer],
        [computer, phone],
      ] as const) {
        one.on("error", () => {});
        one.on("close", () => other.destroy());
      }
    });
    await once(between.listen(0, networkAddress()), "listening");
    const { port } = between.address() as AddressInfo;

    const phone = await newDevice("phone", "Anna’s phone");
    await phone.pair(`http://${networkAddress()}:${port}`, PIN);
    const film = await makeFile(scratch, "film.mp4", 3 * CHUNK);
    await phone.chooseFiles(film);
    await expect(phone.transfer("film.mp4")).toContainText(`Saved on ${COMPUTER}`);
    expect(asleep).toBe(true);
    expect(await contentsOf(saveDir)).toEqual({ "film.mp4": await hashFile(film) });
    between.close();
  });
});
