import { rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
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

const TRIP = {
  "beach.jpg": 300_000,
  "day 1/sunrise.jpg": 200_000,
  "day 1/videos/boat.mp4": 9_000_000,
  "day 2/sunrise.jpg": 1000,
};

test("a phone sends files and a folder to the computer, twice", async ({
  phone,
  saveDir,
  scratch,
}) => {
  const [movie = "", note = ""] = await makeFiles(join(scratch, "files"), {
    "movie.mp4": 20_000_000,
    "note.txt": 12,
  });
  const trip = join(scratch, "Goa trip");
  await makeFiles(trip, TRIP);
  await expect(phone.page.getByRole("radio", { name: COMPUTER, exact: true })).toBeChecked();

  await phone.chooseFiles([movie, note]);
  await expect(phone.transfer("movie.mp4 and 1 more")).toContainText(`Saved on ${COMPUTER}`);
  await phone.chooseFolder(trip);
  await expect(phone.transfer("Goa trip")).toContainText(`Saved on ${COMPUTER}`);
  const files = { "movie.mp4": await hashFile(movie), "note.txt": await hashFile(note) };
  const folder = await contentsOf(trip);
  expect(await contentsOf(saveDir)).toEqual({ ...files, ...inFolder("Goa trip", folder) });

  await phone.chooseFiles([movie, note]);
  await phone.chooseFolder(trip);
  await expect(phone.transfer("movie.mp4 and 1 more")).toHaveCount(2);
  await expect(phone.transfer("Goa trip")).toHaveCount(2);
  for (const again of await phone.page.getByRole("listitem").all()) {
    await expect(again).toContainText(`Saved on ${COMPUTER}`);
  }
  expect(await contentsOf(saveDir)).toEqual({
    ...files,
    "movie (1).mp4": files["movie.mp4"],
    "note (1).txt": files["note.txt"],
    ...inFolder("Goa trip", folder),
    ...inFolder("Goa trip (1)", folder),
  });
});

test("tidying the list of the phone leaves the computer's list alone", async ({
  pc,
  phone,
  saveDir,
  scratch,
}) => {
  await phone.chooseFiles([await makeFile(scratch, "note.txt", 12)]);
  await expect(pc.transfer("note.txt")).toBeVisible();
  const remove = { name: "Remove from list" };
  await phone.transfer("note.txt").getByRole("button", remove).click();
  await expect(phone.transfer("note.txt")).toHaveCount(0);
  // Both pages ask the computer anew.
  for (const { page } of [pc, phone]) await page.reload();
  await expect(pc.transfer("note.txt")).toBeVisible();
  await expect(phone.page.getByRole("heading", { name: "Send to" })).toBeVisible();
  await expect(phone.transfer("note.txt")).toHaveCount(0);

  await pc.transfer("note.txt").getByRole("button", remove).click();
  await expect(pc.transfer("note.txt")).toHaveCount(0);
  expect(Object.keys(await contentsOf(saveDir))).toEqual(["note.txt"]);
});

test("the computer sends one file and a folder to a phone", async ({ pc, phone, scratch }) => {
  const song = await makeFile(scratch, "song.mp3", 5_000_000);
  const trip = join(scratch, "Goa trip");
  await makeFiles(trip, TRIP);
  await pc.sendTo(phone.name, "Through a computer");

  await pc.chooseFiles(song);
  const download = await phone.download(
    phone.transfer("song.mp3").getByRole("link", { name: "Download", exact: true }),
  );
  expect(download.name).toBe("song.mp3");
  expect(await hashFile(download.path)).toBe(await hashFile(song));

  await pc.chooseFolder(trip);
  const received = phone.transfer("Goa trip");
  const zip = await phone.download(received.getByRole("link", { name: "Download all (.zip)" }));
  expect(zip.name).toBe("Goa trip.zip");
  expect(await unzip(zip.path, scratch)).toEqual(inFolder("Goa trip", await contentsOf(trip)));

  await received.getByText("Show 4 files").click();
  const one = await phone.download(
    received.getByRole("link", { name: "Download Goa trip/day 1/sunrise.jpg" }),
  );
  expect(await hashFile(one.path)).toBe(await hashFile(join(trip, "day 1/sunrise.jpg")));
});

test("the sender reads that everything arrived at the other phone", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const trip = join(scratch, "Goa trip");
  await makeFiles(trip, { "beach.jpg": 1000, "day 2/boat.mp4": 1000 });
  await phone.sendTo(otherPhone.name, "Through a computer");
  await phone.chooseFolder(trip);
  const sent = phone.transfer("Goa trip");
  await expect(sent).toContainText(`${otherPhone.name} can download it now, or later.`);
  await otherPhone.download(otherPhone.page.getByRole("link", { name: "Download all (.zip)" }));
  await expect(sent).toContainText(`Sent. Everything arrived at ${otherPhone.name}.`);
  await phone.page.reload();
  await expect(sent).toContainText(`Everything arrived at ${otherPhone.name}.`);
});

test("sender and owner see which file could not be saved, and when it worked later", async ({
  pc,
  phone,
  saveDir,
  scratch,
}) => {
  const trip = join(scratch, "Goa trip");
  await makeFiles(trip, { "beach.jpg": 1000, "day 2/boat.mp4": CHUNK });
  // Once the first file is there, another one takes the name of the folder of the second.
  const inTheWay = join(saveDir, "Goa trip", "day 2");
  let requests = 0;
  await phone.page.route("**/chunks", async (route) => {
    if (requests++ > 0) await writeFile(inTheWay, "");
    await route.continue();
  });
  await phone.chooseFolder(trip);
  const [sent, received] = [phone.transfer("Goa trip"), pc.transfer("Goa trip")];
  const reason = "Another file has the name of its folder.";
  await expect(sent).toContainText(`1 of 2 files could not be saved on ${COMPUTER}.`);
  await expect(sent).toContainText("Keep your copy.");
  await expect(received).toContainText(`1 of 2 files could not be saved in ${saveDir}`);
  for (const card of [sent, received]) {
    await expect(card).toContainText(`Goa trip/day 2/boat.mp4${reason}`);
    await expect(card).not.toContainText("Saved");
  }
  await phone.page.reload();
  await expect(sent).toContainText("1 of 2 files could not be saved");
  await sent.getByRole("button", { name: "Try again" }).click();
  await expect(sent).toContainText("Tried again just now. It still doesn’t work.");

  await rm(inTheWay);
  await received.getByRole("button", { name: "Try again" }).click();
  await expect(received).toContainText(`Saved in ${saveDir}`);
  await expect(sent).toContainText(`Saved on ${COMPUTER}`);
  expect(await contentsOf(saveDir)).toEqual(inFolder("Goa trip", await contentsOf(trip)));
});

test("a name that was taken gets a number, and both sides say so", async ({
  phone,
  pc,
  saveDir,
  scratch,
}) => {
  await writeFile(join(saveDir, "report.txt"), "an earlier one");
  await phone.chooseFiles(await makeFile(scratch, "report.txt", 1000));
  const sent = phone.transfer("report.txt");
  const words = `Saved on ${COMPUTER} as “report (1).txt”, in the folder “${basename(saveDir)}”`;
  await expect(sent).toContainText(words);
  await expect(pc.transfer("report.txt")).toContainText(`Saved as “report (1).txt” in ${saveDir}`);
  await phone.page.reload();
  await expect(sent).toContainText(words);
});

test("bumblebee send offers one file, or several as a zip", async ({
  start,
  newDevice,
  saveDir,
  scratch,
}) => {
  const song = await makeFile(scratch, "song.mp3", 5_000_000);
  const trip = join(scratch, "Goa trip");
  await makeFiles(trip, TRIP);

  const one = await start("send", song, ...serveArgs(saveDir));
  const phone = await newDevice("phone", "Anna’s phone");
  // The link in the QR code; no PIN to type.
  await phone.page.goto(one.joinLink);
  const link = phone.transfer("song.mp3").getByRole("link", { name: "Download", exact: true });
  expect(await hashFile((await phone.download(link)).path)).toBe(await hashFile(song));

  const several = await start("send", trip, song, ...serveArgs(join(scratch, "elsewhere")));
  await phone.page.goto(several.joinLink);
  const all = phone
    .transfer("Goa trip and 1 more")
    .getByRole("link", { name: "Download all (.zip)" });
  expect(await unzip((await phone.download(all)).path, scratch)).toEqual({
    ...inFolder("Goa trip", await contentsOf(trip)),
    "song.mp3": await hashFile(song),
  });
});

test("a phone sends to another phone, and a third one sees nothing of it", async ({
  server,
  phone,
  otherPhone,
  newDevice,
  scratch,
}) => {
  const third = await newDevice("phone", "Zoya’s phone");
  await third.pair(server.address, PIN);
  const video = await makeFile(scratch, "video.mp4", 12_000_000);
  const forComputer = await makeFile(scratch, "salary.pdf", 5000);

  await phone.sendTo(otherPhone.name, "Through a computer");
  await phone.chooseFiles(video);
  const download = await otherPhone.download(
    otherPhone.transfer("video.mp4").getByRole("link", { name: "Download", exact: true }),
  );
  expect(await hashFile(download.path)).toBe(await hashFile(video));
  await phone.sendTo(COMPUTER);
  await phone.chooseFiles(forComputer);
  await expect(phone.transfer("salary.pdf")).toContainText("Saved on");

  // A poll that began after everything was sent.
  await third.page.waitForResponse(/\/api\/state$/);
  await third.page.waitForResponse(/\/api\/state$/);
  await expect(third.page.getByText("Nothing here yet.")).toBeVisible();
  await expect(third.page.getByRole("listitem")).toHaveCount(0);

  // Nor by asking the server for it.
  const { transfers } = await (await phone.page.request.get(`${server.address}/api/state`)).json();
  expect(transfers).toHaveLength(2);
  for (const { id } of transfers) {
    for (const path of ["", "/files", "/files/0", "/zip"]) {
      const answer = await third.page.request.get(`${server.address}/api/transfers/${id}${path}`);
      expect([403, 404], `${path} answered ${answer.status()}`).toContain(answer.status());
    }
  }
});

test("an open list of files offers more while they arrive", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const folder = join(scratch, "trip");
  await makeFiles(folder, { "a.txt": 5, "b.bin": 2 * CHUNK, "c.bin": 8 * CHUNK });
  await phone.sendTo(otherPhone.name, "Through a computer");
  await phone.slowDown(5_000_000);
  await phone.chooseFolder(folder);
  const card = otherPhone.transfer("trip");
  await card.getByText("Show 3 files").click();
  const links = card.getByRole("link", { name: /Download trip/ });
  await expect(links).toHaveCount(1);
  await expect(links).toHaveCount(2);
  await expect(card).toContainText("On its way");
});
