import { join } from "node:path";
import { contentsOf, hashFile, inFolder, makeFile, makeFiles, unzip } from "../support/files";
import { COMPUTER } from "../support/test";
import { expect, test } from "./test";

const TRIP = {
  "beach.jpg": 300_000,
  "day 1/sunrise.jpg": 200_000,
  "day 1/videos/boat.mp4": 9_000_000,
  "day 2/sunrise.jpg": 1000,
};

test("what Chrome on Android offers on plain http", async ({ android }) => {
  const { page } = android.device;
  const offers = await page.evaluate(() => ({
    secure: isSecureContext,
    folderPicker: "showDirectoryPicker" in window,
    folderInput: "webkitdirectory" in HTMLInputElement.prototype,
    wakeLock: "wakeLock" in navigator,
    storage: "storage" in navigator,
    serviceWorker: "serviceWorker" in navigator,
    subtle: Boolean(crypto.subtle),
    randomUUID: "randomUUID" in crypto,
    clipboard: "clipboard" in navigator,
  }));
  console.log(await android.shell("dumpsys package com.android.chrome | grep -m1 versionName"));
  // If one of these turns up some day, the page has a better way that needs a test.
  expect(offers).toEqual({
    secure: false,
    folderPicker: false,
    folderInput: true,
    wakeLock: false,
    storage: false,
    serviceWorker: false,
    subtle: false,
    randomUUID: false,
    clipboard: false,
  });
});

test("files chosen in Android's picker arrive on the computer", async ({
  android,
  saveDir,
  scratch,
}) => {
  const files = join(scratch, "files");
  await makeFiles(files, { "movie.mp4": 20_000_000, "note.txt": 12, "not me.txt": 5 });
  await android.adb("push", `${files}/.`, "/sdcard/Download/");
  await android.chooseFiles(["movie.mp4", "note.txt"]);
  await expect(android.device.transfer("movie.mp4 and 1 more")).toContainText(
    `Saved on ${COMPUTER}`,
  );
  const { "not me.txt": _, ...chosen } = await contentsOf(files);
  expect(await contentsOf(saveDir)).toEqual(chosen);
});

test("a folder chosen in Android's picker arrives with its subfolders", async ({
  android,
  saveDir,
  scratch,
}) => {
  const trip = join(scratch, "Goa trip");
  await makeFiles(trip, TRIP);
  await android.adb("push", trip, "/sdcard/Pictures/");
  await android.chooseFolder("Goa trip");
  await expect(android.device.transfer("Goa trip")).toContainText(`Saved on ${COMPUTER}`);
  expect(await contentsOf(saveDir)).toEqual(inFolder("Goa trip", await contentsOf(trip)));
});

test("a page that Android ends while a folder is chosen says so", async ({ android }) => {
  await android.losePageWhileChoosing();
  const { page } = android.device;
  await expect(page.getByRole("alert")).toContainText(
    "Android closed this page while you were choosing a folder",
  );
  await expect(page.getByRole("button", { name: "Choose the folder again" })).toBeVisible();
});

test("a file and a folder from the computer end up in Downloads", async ({
  android,
  pc,
  scratch,
}) => {
  const song = await makeFile(scratch, "song.mp3", 5_000_000);
  const trip = join(scratch, "Goa trip");
  await makeFiles(trip, TRIP);
  pc.sendTo("Anna’s phone", "Through a computer");

  await pc.chooseFiles(song);
  const { device } = android;
  await device.transfer("song.mp3").getByRole("link", { name: "Download", exact: true }).click();
  expect(await android.hashDownload("song.mp3")).toBe(await hashFile(song));

  await pc.chooseFolder(trip);
  const all = device.transfer("Goa trip").getByRole("link", { name: "Download all (.zip)" });
  await all.click();
  await android.tap("Keep"); // see #150
  const zip = await android.pullDownload("Goa trip.zip", scratch);
  expect(await unzip(zip, scratch)).toEqual(inFolder("Goa trip", await contentsOf(trip)));
});
