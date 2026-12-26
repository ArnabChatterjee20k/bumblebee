import { truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, Page } from "@playwright/test";
import { Device } from "../support/device";
import {
  CHUNK,
  contentsOf,
  hashFile,
  inFolder,
  makeFile,
  makeFiles,
  unzip,
  whileRenamed,
} from "../support/files";
import { COMPUTER, expect, PIN, test } from "../support/test";

const TRIP = {
  "beach.jpg": 300_000,
  "day 1/sunrise.jpg": 200_000,
  "day 1/videos/boat.mp4": 9_000_000,
  "day 2/sunrise.jpg": 1000,
};

test("a phone sends a file and a folder directly to another phone", async ({
  phone,
  otherPhone,
  saveDir,
  scratch,
}) => {
  const video = await makeFile(scratch, "video.mp4", 60_000_000);
  const trip = join(scratch, "Goa trip");
  await makeFiles(trip, TRIP);
  phone.sendTo(otherPhone.name, "Directly");

  await phone.chooseFiles(video);
  const question = otherPhone.transfer("video.mp4");
  await expect(question).toContainText("Anna’s phone wants to send you video.mp4");
  // Both people see the same number, so nobody sits in between.
  const number = /\d{3} \d{3}/.exec(await question.innerText())?.[0] ?? "no number";
  await expect(phone.transfer("video.mp4")).toContainText(number);
  await expect(question).toContainText("compare them before you accept");
  await expect(phone.transfer("video.mp4")).toContainText(
    "compare them before Ravi’s phone accepts",
  );
  await expect(question).toContainText("If they differ, someone may be in between: press Decline");
  await expect(phone.transfer("video.mp4")).toContainText("press Cancel");
  const download = await otherPhone.accept("video.mp4");
  expect(download.name).toBe("video.mp4");
  expect(await hashFile(download.path)).toBe(await hashFile(video));
  await expect(phone.transfer("video.mp4")).toContainText("Everything arrived at Ravi’s phone");
  await expect(question).toContainText(
    "Arrived. If the browser asks about it, choose “Download”. Then look for it in this phone’s Downloads. There may be a number after its name.",
  );

  await phone.chooseFolder(trip);
  const zip = await otherPhone.accept("Goa trip");
  expect(zip.name).toBe("Goa trip.zip");
  expect(await unzip(zip.path, scratch)).toEqual(inFolder("Goa trip", await contentsOf(trip)));
  // Over http, Chrome holds a zip back until the person agrees, and the page can't see the answer.
  const received = otherPhone.transfer("Goa trip");
  await expect(received).toContainText(
    "Arrived. If the browser asks about “Goa trip.zip”, choose “Keep”, “Download” or “Download anyway”. Then look for it in this phone’s Downloads.",
  );
  await expect(received).not.toContainText("Saved");
  await expect(phone.transfer("Goa trip")).toContainText("Everything arrived at Ravi’s phone");
  const again = await otherPhone.download(received.getByRole("button", { name: "Download again" }));
  expect(again.name).toBe("Goa trip.zip");
  expect(await hashFile(again.path)).toBe(await hashFile(zip.path));

  // The computer only introduced them.
  expect(await contentsOf(saveDir)).toEqual({});
});

test("the computer's page and a phone send to each other directly", async ({
  pc,
  phone,
  saveDir,
  scratch,
}) => {
  const [song = "", photo = ""] = await makeFiles(join(scratch, "files"), {
    "song.mp3": 5_000_000,
    "photo.jpg": 3_000_000,
  });
  pc.sendTo(phone.name, "Directly");
  await pc.chooseFiles(song);
  expect(await hashFile((await phone.accept("song.mp3")).path)).toBe(await hashFile(song));

  phone.sendTo(COMPUTER, "Directly");
  await phone.chooseFiles(photo);
  expect(await hashFile((await pc.accept("photo.jpg")).path)).toBe(await hashFile(photo));
  expect(await contentsOf(saveDir)).toEqual({});
});

/** The picker belongs to the system, where tests can't tap. A folder of the browser's own stands in. */
const useBrowserFolder = (device: Device) =>
  device.page.evaluate(() => {
    Object.assign(window, { showDirectoryPicker: () => navigator.storage.getDirectory() });
  });

/** What is in the folder that stands in for the chosen one, with hashes. */
const inChosenFolder = (device: Device): Promise<Record<string, string>> =>
  device.page.evaluate(async () => {
    const files: Record<string, string> = {};
    const walk = async (folder: FileSystemDirectoryHandle, path: string) => {
      for await (const [name, handle] of folder.entries()) {
        if (handle.kind === "directory") {
          await walk(handle as FileSystemDirectoryHandle, `${path}${name}/`);
          continue;
        }
        const file = await (handle as FileSystemFileHandle).getFile();
        const hash = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
        files[path + name] = Array.from(new Uint8Array(hash), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
      }
    };
    await walk(await navigator.storage.getDirectory(), "");
    return files;
  });

/**
 * The browser itself refuses to store more than this for the page. Before the page is opened,
 * because Chrome goes on for a while with what it counted before.
 */
async function limitStorage(page: Page, address: string, bytes: number): Promise<void> {
  const session = await page.context().newCDPSession(page);
  const { origin } = new URL(address);
  await session.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: bytes });
}

/** With a profile on disk, as people have. Playwright's usual pages are private windows. */
async function laptopWithProfile(
  browser: Browser,
  address: string,
  scratch: string,
  mayStore?: number,
) {
  const profile = await browser.browserType().launchPersistentContext(join(scratch, "profile"));
  const page = await profile.newPage();
  const localhost = address.replace(/\/\/[^:]+/, "//localhost");
  if (mayStore) await limitStorage(page, localhost, mayStore);
  const laptop = new Device(page, "Meera’s laptop");
  await laptop.pair(localhost, PIN);
  return { profile, laptop };
}

/** A phone whose page may store little. */
async function phoneWithLittleSpace(browser: Browser, address: string, bytes: number) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await limitStorage(page, address, bytes);
  const device = new Device(page, "Tara’s phone");
  await device.pair(address, PIN);
  return device;
}

test("after a folder that didn't fit, its pieces can be deleted and files arrive again", async ({
  browser,
  server,
  phone,
  scratch,
}) => {
  test.slow();
  const otherPhone = await phoneWithLittleSpace(browser, server.address, 40_000_000);
  const [first = "", second = ""] = await makeFiles(join(scratch, "files"), {
    "first.jpg": 3_000_000,
    "second.jpg": 9_000_000,
  });
  const trip = join(scratch, "Goa trip");
  const films = Array.from({ length: 24 }, (_, i) => [`film ${i}.mp4`, CHUNK]);
  await makeFiles(trip, Object.fromEntries(films));
  phone.sendTo(otherPhone.name, "Directly");
  await phone.chooseFiles(first);
  await otherPhone.accept("first.jpg");

  await phone.chooseFolder(trip);
  const folder = otherPhone.transfer("Goa trip");
  await folder.getByRole("button", { name: "Accept" }).click();
  const numbers = /This needs 201 MB, but .* only [\d.]+ MB\./;
  await expect(folder).toContainText(numbers, { timeout: 90_000 });
  await expect(phone.transfer("Goa trip")).toContainText(numbers);

  await phone.chooseFiles(second);
  const small = otherPhone.transfer("second.jpg");
  await small.getByRole("button", { name: "Accept" }).click();
  await expect(small).toContainText("This needs 9.0 MB, but the browser lets this page store");
  await small.getByRole("button", { name: /^Delete “Goa trip” \([\d.]+ MB\)$/ }).click();
  await small.getByRole("button", { name: /^Delete [\d.]+ MB\?$/ }).click();
  await expect(folder).toHaveCount(0);
  // On plain http the browser doesn't say whether the space is free.
  await expect(small).toContainText("Deleted. Anna’s phone can try again.", { timeout: 40_000 });

  await phone.chooseFiles(second);
  const again = otherPhone.transfer("second.jpg");
  await expect(again.getByRole("button", { name: "Accept" })).toBeVisible();
  expect(await hashFile((await otherPhone.accept("second.jpg")).path)).toBe(await hashFile(second));
  await otherPhone.page.context().close();
});

for (const [what, before, tooBig, next] of [
  ["pieces of an unfinished file", 3_000_000, 20 * CHUNK, 9_000_000],
  ["the copy of a finished one", 5 * CHUNK, 4 * CHUNK, 4 * CHUNK],
] as const) {
  test(`after deleting ${what}, the same page takes files at once`, async ({
    browser,
    server,
    phone,
    scratch,
  }) => {
    test.setTimeout(180_000);
    // Private windows free space at once. This one is a normal window.
    const { profile, laptop } = await laptopWithProfile(browser, server.address, scratch, 60e6);
    const folder = join(scratch, "films");
    const [first = "", big = ""] = await makeFiles(folder, { first: before, big: tooBig });
    phone.sendTo(laptop.name, "Directly");
    await phone.chooseFiles(first);
    await laptop.accept("first");
    await phone.chooseFiles(big);
    const refused = laptop.transfer("big");
    await refused.getByRole("button", { name: "Accept", exact: true }).click();
    await expect(refused).toContainText("but the browser lets this page store", {
      timeout: 60_000,
    });
    const isCopy = before > tooBig;
    const label = isCopy ? /^Delete “first”/ : /^Delete what arrived/;
    await refused.getByRole("button", { name: label }).click();
    await refused.getByRole("button", { name: /^Delete [\d.]+ MB\?$/ }).click();
    if (isCopy) await expect(refused).toContainText("Deleted.");
    else await expect(refused).toHaveCount(0);

    const film = await makeFile(scratch, "next", next);
    await phone.chooseFiles(film);
    expect(await hashFile((await laptop.accept("next")).path)).toBe(await hashFile(film));
    await profile.close();
  });
}

test("deleted space is free soon, though the page read the files long ago and is quiet now", async ({
  browser,
  server,
  phone,
  scratch,
}) => {
  test.setTimeout(180_000);
  const { profile, laptop } = await laptopWithProfile(browser, server.address, scratch, 60e6);
  const [first = "", big = ""] = await makeFiles(join(scratch, "films"), {
    first: 5 * CHUNK,
    big: 4 * CHUNK,
  });
  phone.sendTo(laptop.name, "Directly");
  await phone.chooseFiles(first);
  await laptop.accept("first");
  // What survives some rounds of cleaning up is looked at much more rarely from then on.
  await laptop.page.evaluate(async () => {
    const kept: object[][] = [];
    for (let round = 0; round < 40; round++) {
      kept[round % 2] = Array.from({ length: 200_000 }, (_, n) => ({ n }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
  await phone.chooseFiles(big);
  const refused = laptop.transfer("big");
  await refused.getByRole("button", { name: "Accept", exact: true }).click();
  await refused.getByRole("button", { name: /^Delete “first”/ }).click({ timeout: 60_000 });
  await refused.getByRole("button", { name: /^Delete [\d.]+ MB\?$/ }).click();
  await expect(refused).toContainText("can send these files again now", { timeout: 10_000 });
  await profile.close();
});

test("what the browser has no space for goes into a folder, or is refused at once", async ({
  pc,
  phone,
  scratch,
}) => {
  const trip = join(scratch, "Goa trip");
  await makeFiles(trip, { "a.mp4": 3_000_000, "b.mp4": 3_000_000 });
  await pc.page.evaluate(() => {
    navigator.storage.estimate = async () => ({ quota: 5_000_000, usage: 1_000_000 });
  });
  await useBrowserFolder(pc);
  phone.sendTo(COMPUTER, "Directly");
  await phone.chooseFolder(trip);
  const card = pc.transfer("Goa trip");
  await expect(card).toContainText(
    "This needs 6.0 MB, but the browser lets this page store only 4.0 MB.",
  );
  await expect(card.getByRole("button", { name: "Accept", exact: true })).toHaveCount(0);
  await card.getByRole("button", { name: "Accept into folder…" }).click();
  await expect(phone.transfer("Goa trip")).toContainText("Everything arrived");
  expect(await inChosenFolder(pc)).toEqual(inFolder("Goa trip", await contentsOf(trip)));

  await pc.page.evaluate(() => Object.assign(window, { showDirectoryPicker: undefined }));
  const film = await makeFile(scratch, "film.mp4", 6_000_000);
  await phone.chooseFiles(film);
  await expect(phone.transfer("film.mp4")).toContainText("doesn’t have enough space for this");
  await expect(phone.transfer("film.mp4")).not.toContainText("4.0 MB");
  await expect(pc.transfer("film.mp4")).toContainText("Private windows get little");
});

test("a film larger than the 10 GiB that Chrome tells every page can be accepted", async ({
  browser,
  server,
  phone,
  scratch,
}) => {
  // Takes no space on the disk, and only its size is told before anyone accepts.
  const film = join(scratch, "film.mp4");
  await writeFile(film, "");
  await truncate(film, 12_000_000_000);
  const { profile, laptop } = await laptopWithProfile(browser, server.address, scratch);
  const free = await laptop.page.evaluate(async () => {
    const { quota = 0, usage = 0 } = await navigator.storage.estimate();
    return quota - usage;
  });
  // Otherwise this test shows nothing, and the page may have to look at the number in another way.
  expect(free).toBe(10 * 2 ** 30);
  phone.sendTo(laptop.name, "Directly");
  await phone.chooseFiles(film);
  await expect(phone.transfer("film.mp4")).toContainText(/Waiting for .* to accept/);
  await laptop.page.waitForTimeout(1000); // it may still be compared
  const card = laptop.transfer("film.mp4");
  await expect(card).not.toContainText("This needs");
  await expect(card.getByRole("button", { name: "Accept", exact: true })).toBeVisible();
  await profile.close();
});

test("thousands of files go into a folder of choice", async ({
  browser,
  server,
  phone,
  scratch,
}) => {
  test.setTimeout(240_000);
  // Only with a profile on disk Chrome ended the page in the middle.
  const { profile, laptop } = await laptopWithProfile(browser, server.address, scratch);
  await useBrowserFolder(laptop);
  const folder = join(scratch, "Notes");
  const names = Array.from({ length: 1500 }, (_, i) => `note ${i}.txt`);
  await makeFiles(folder, Object.fromEntries(names.map((name) => [name, 4000])));
  phone.sendTo(laptop.name, "Directly");
  await phone.chooseFolder(folder);
  await laptop.page.getByRole("button", { name: "Accept into folder…" }).click();
  await expect(phone.transfer("Notes")).toContainText("Everything arrived at Meera’s laptop", {
    timeout: 90_000,
  });
  expect(await inChosenFolder(laptop)).toEqual(inFolder("Notes", await contentsOf(folder)));
  await profile.close();
});

test("files sent directly go into a folder of choice, next to what is there", async ({
  pc,
  phone,
  scratch,
}) => {
  const trip = join(scratch, "Goa trip");
  await makeFiles(trip, TRIP);
  await useBrowserFolder(pc);
  phone.sendTo(COMPUTER, "Directly");
  const folder = inFolder("Goa trip", await contentsOf(trip));

  for (const time of ["first", "second"]) {
    await phone.chooseFolder(trip);
    await pc.page.getByRole("button", { name: "Accept into folder…" }).click();
    await expect(phone.transfer("Goa trip"), `${time} time`).toContainText(
      `Everything arrived at Browser on ${COMPUTER}`,
    );
    await expect(pc.transfer("Goa trip")).toContainText("Saved in the folder you chose");
    await pc.page.getByRole("button", { name: "Remove from list" }).click();
    await phone.page.getByRole("button", { name: "Remove from list" }).click();
  }
  const received = await inChosenFolder(pc);
  const again = Object.entries(folder).map(([path, hash]) => [
    path.replace(/(\.\w+)$/, " (1)$1"),
    hash,
  ]);
  expect(received).toEqual({ ...folder, ...Object.fromEntries(again) });
});

for (const moment of ["is made", "is still empty", "is whole"]) {
  test(`a reload when a file in the chosen folder ${moment} leaves it there once`, async ({
    pc,
    phone,
    scratch,
  }) => {
    const film = await makeFile(scratch, "film.mp4", CHUNK);
    const chooseFolder = () => {
      Object.assign(window, { showDirectoryPicker: () => navigator.storage.getDirectory() });
    };
    // Now, and after the reload below. Not with a reload before sending: until the phone has heard
    // of it, it sends to the page that is gone, and then asks to choose the device again.
    await pc.page.evaluate(chooseFolder);
    await pc.page.addInitScript(chooseFolder);
    // The browser does its part, but the page never hears of it.
    await pc.page.evaluate((moment) => {
      const stopped = new Promise<never>(() => {});
      const folder = FileSystemDirectoryHandle.prototype;
      const writable = FileSystemWritableFileStream.prototype;
      if (moment === "is made") {
        const getFileHandle = folder.getFileHandle;
        folder.getFileHandle = async function (name, options) {
          const file = await getFileHandle.call(this, name, options);
          return options?.create ? stopped : file;
        };
      } else if (moment === "is still empty") {
        writable.write = () => stopped;
      } else {
        const close = writable.close;
        writable.close = async function () {
          await close.call(this);
          return stopped;
        };
      }
    }, moment);
    phone.sendTo(COMPUTER, "Directly");
    await phone.chooseFiles(film);
    const accept = pc.page.getByRole("button", { name: "Accept into folder…" });
    await accept.click();
    const whole = { "film.mp4": await hashFile(film) };
    await expect
      .poll(() => inChosenFolder(pc).catch(whileRenamed))
      .toMatchObject(moment === "is whole" ? whole : { "film.mp4": expect.any(String) });

    await pc.page.reload();
    await accept.click();
    await expect(phone.transfer("film.mp4")).toContainText(
      `Everything arrived at Browser on ${COMPUTER}`,
    );
    expect(await inChosenFolder(pc)).toEqual(whole);
  });
}

test("the other person says no", async ({ phone, otherPhone, scratch }) => {
  phone.sendTo(otherPhone.name, "Directly");
  await phone.chooseFiles(await makeFile(scratch, "video.mp4", 1_000_000));
  const question = otherPhone.transfer("video.mp4");
  await question.getByRole("button", { name: "Decline" }).click();
  await expect(question).toContainText("Declined");
  await expect(phone.transfer("video.mp4")).toContainText("Ravi’s phone said no");
});

test("a device with its own PIN asks for it", async ({ phone, otherPhone, scratch }) => {
  const settings = await otherPhone.openSettings();
  await settings.getByLabel("PIN to send to this device directly").fill("7351");
  await settings.getByRole("button", { name: "Turn on" }).click();
  await expect(settings.getByRole("button", { name: "Turn off PIN" })).toBeVisible();
  await otherPhone.closeDialog();
  const note = await makeFile(scratch, "note.txt", 100);

  phone.sendTo(otherPhone.name, "Directly");
  await phone.chooseFiles(note);
  const sent = phone.transfer("note.txt");
  await sent.getByLabel("PIN for Ravi’s phone").fill("1111");
  await sent.getByRole("button", { name: "Send PIN" }).click();
  await expect(sent.getByRole("alert")).toHaveText("That PIN is not right. Try again.");
  await expect(otherPhone.transfer("note.txt")).toHaveCount(0);

  await sent.getByLabel("PIN for Ravi’s phone").fill("7351");
  await sent.getByRole("button", { name: "Send PIN" }).click();
  const download = await otherPhone.accept("note.txt");
  expect(await hashFile(download.path)).toBe(await hashFile(note));
});

test("a page whose stored data was deleted says that its PIN is gone", async ({ phone }) => {
  const settings = await phone.openSettings();
  await settings.getByLabel("PIN to send to this device directly").fill("7351");
  await settings.getByRole("button", { name: "Turn on" }).click();
  await expect(settings.getByRole("button", { name: "Turn off PIN" })).toBeVisible();
  // Chrome does this by itself when the disk is full.
  await phone.page.evaluate(() => void indexedDB.deleteDatabase("bumblebee-direct"));
  await phone.page.reload();
  const banner = phone.page.getByRole("alert").filter({ hasText: "deleted" });
  await expect(banner).toContainText("The PIN to send to this device directly is gone");
  await phone.page.reload();
  await banner.getByRole("button", { name: "OK" }).click();
  await expect(banner).toHaveCount(0);
  await phone.page.reload();
  await phone.isReady();
  await expect(banner).toHaveCount(0);
});
