import { join } from "node:path";
import {
  CHUNK,
  contentsOf,
  hashFile,
  inFolder,
  makeFile,
  makeFiles,
  unzip,
} from "../support/files";
import { COMPUTER, expect, test } from "../support/test";

/** The sizes where cutting into pieces goes wrong first. */
const SIZES = {
  "empty.txt": 0,
  "one byte.txt": 1,
  "one piece.bin": CHUNK,
  "one piece and a byte.bin": CHUNK + 1,
};

const NAMES = {
  "गोवा यात्रा/समुद्र तट.jpg": 2000,
  "गोवा यात्रा/🏖️ beach 🐝.jpg": 3000,
  "it's/mum's photo.jpg": 1000,
  ".hidden": 500,
  "  two  spaces.txt": 100,
  "100% #1 & more.txt": 100,
  // Windows can't have a file with this name.
  ...(process.platform !== "win32" && { 'the "best" day.txt': 200 }),
};

for (const [title, sizes] of [
  ["empty, tiny and exactly one piece", SIZES],
  ["with names in Hindi, emoji, spaces, quotes and a leading dot", NAMES],
] as const) {
  test(`files ${title}, through the computer`, async ({ pc, phone, saveDir, scratch }) => {
    const folder = join(scratch, "Mixed");
    await makeFiles(folder, sizes);
    const expected = inFolder("Mixed", await contentsOf(folder));

    await phone.chooseFolder(folder);
    await expect(phone.transfer("Mixed")).toContainText(`Saved on ${COMPUTER}`);
    expect(await contentsOf(saveDir)).toEqual(expected);

    await pc.sendTo(phone.name, "Through a computer");
    await pc.chooseFolder(folder);
    const zip = await phone.download(
      phone.page.getByRole("link", { name: "Download all (.zip)", exact: true }),
    );
    expect(await unzip(zip.path, scratch)).toEqual(expected);
  });

  test(`files ${title}, directly`, async ({ phone, otherPhone, scratch }) => {
    const folder = join(scratch, "Mixed");
    await makeFiles(folder, sizes);
    await phone.sendTo(otherPhone.name, "Directly");
    await phone.chooseFolder(folder);
    const zip = await otherPhone.accept("Mixed");
    // A page doesn't know where the zip will be opened, so its names suit every system.
    const expected = Object.entries(inFolder("Mixed", await contentsOf(folder)));
    expect(await unzip(zip.path, scratch)).toEqual(
      Object.fromEntries(expected.map(([path, hash]) => [path.replaceAll('"', "_"), hash])),
    );
  });
}

test("a single file keeps its unusual name, and an empty one arrives too", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const files = await makeFiles(scratch, { "🐝 मधुमक्खी's “day”.txt": 300, "nothing.txt": 0 });
  for (const route of ["Through a computer", "Directly"] as const) {
    await phone.sendTo(otherPhone.name, route);
    for (const file of files) {
      const name = file.slice(scratch.length + 1);
      await phone.chooseFiles(file);
      const received = otherPhone.transfer(name).filter({
        hasText: route === "Directly" ? "wants to send you" : "sent you",
      });
      const download = await otherPhone.download(
        route === "Directly"
          ? received.getByRole("button", { name: "Accept", exact: true })
          : received.getByRole("link", { name: "Download", exact: true }),
      );
      expect(download.name).toBe(name);
      expect(await hashFile(download.path)).toBe(await hashFile(file));
    }
  }
});

test("2,000 small files arrive, many in one request", async ({
  pc,
  phone,
  otherPhone,
  saveDir,
  scratch,
}) => {
  // It sends them twice and compares every one, which takes a busy machine long.
  test.setTimeout(120_000);
  const folder = join(scratch, "Photos");
  const sizes = Array.from({ length: 2000 }, (_, i) => [`${i % 20}/photo ${i}.jpg`, i % 3000]);
  await makeFiles(folder, Object.fromEntries(sizes));
  const expected = inFolder("Photos", await contentsOf(folder));
  let requests = 0;
  phone.page.on("request", (request) => {
    if (request.url().endsWith("/chunks")) requests++;
  });

  await phone.chooseFolder(folder);
  await expect(phone.transfer("Photos")).toContainText("2,000 files");
  await expect(phone.transfer("Photos")).toContainText(`Saved on ${COMPUTER}`);
  expect(await contentsOf(saveDir)).toEqual(expected);
  expect(requests).toBeLessThan(20);

  await pc.sendTo(otherPhone.name, "Directly");
  await pc.chooseFolder(folder);
  const zip = await otherPhone.accept("Photos");
  expect(await unzip(zip.path, scratch)).toEqual(expected);
});

test("a large file arrives whole both ways", async ({ pc, phone, saveDir, scratch }) => {
  const film = await makeFile(scratch, "film.mkv", 150_000_000);
  const hash = await hashFile(film);
  await phone.chooseFiles(film);
  await expect(phone.transfer("film.mkv")).toContainText(`Saved on ${COMPUTER}`);
  expect(await contentsOf(saveDir)).toEqual({ "film.mkv": hash });

  await pc.sendTo(phone.name, "Directly");
  await pc.chooseFiles(film);
  const received = phone.transfer("film.mkv").filter({ hasText: "wants to send you" });
  const download = await phone.download(received.getByRole("button", { name: "Accept" }));
  expect(await hashFile(download.path)).toBe(hash);
});
