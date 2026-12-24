import { join } from "node:path";
import { contentsOf, hashFile, inFolder, makeFiles, unzip } from "../support/files";
import { COMPUTER, expect, phoneIsFirefox, test } from "../support/wifi-test";

const TRIP = {
  "beach.jpg": 300_000,
  "day 1/sunrise.jpg": 200_000,
  "day 1/videos/boat.mp4": 9_000_000,
  "day 2/sunrise.jpg": 1000,
};

async function makeAll(scratch: string) {
  const files = await makeFiles(join(scratch, "files"), {
    "movie.mp4": 20_000_000,
    "note.txt": 12,
  });
  const trip = join(scratch, "Goa trip");
  await makeFiles(trip, TRIP);
  return { files, trip };
}

test("each device is on its own, and phones get plain http", async ({
  wifi,
  server,
  pc,
  phone,
  otherPhone,
}) => {
  // The printed link leads there too.
  expect(new URL(server.joinLink).origin).toBe(server.address);
  const all = [COMPUTER, phone.name, otherPhone.name];
  expect(new Set(all.map((name) => wifi.device(name, "phone").address)).size).toBe(3);
  for (const { page } of [phone, otherPhone]) {
    expect(new URL(page.url()).origin).toBe(server.address);
    expect(await page.evaluate(() => window.isSecureContext)).toBe(false);
  }
  const programs = [pc, phone, otherPhone].map(({ page }) => page.context().browser());
  expect(new Set(programs).size).toBe(3);
});

test("files and a folder go to the computer and back through it", async ({
  pc,
  phone,
  saveDir,
  scratch,
}) => {
  const { files, trip } = await makeAll(scratch);
  const sent = { ...(await contentsOf(join(scratch, "files"))) };
  const folder = inFolder("Goa trip", await contentsOf(trip));

  await phone.sendTo(COMPUTER, "Save it there");
  await phone.chooseFiles(files);
  await expect(phone.transfer("movie.mp4 and 1 more")).toContainText(`Saved on ${COMPUTER}`);
  await phone.chooseFolder(trip);
  await expect(phone.transfer("Goa trip")).toContainText(`Saved on ${COMPUTER}`);
  expect(await contentsOf(saveDir)).toEqual({ ...sent, ...folder });

  await pc.sendTo(phone.name, "Through a computer");
  await pc.chooseFiles(files);
  await pc.chooseFolder(trip);
  for (const [label, contents] of [
    ["movie.mp4 and 1 more", sent],
    ["Goa trip", folder],
  ] as const) {
    const link = phone.transfer(label).getByRole("link", { name: "Download all (.zip)" });
    expect(await unzip((await phone.download(link)).path, scratch)).toEqual(contents);
  }
});

for (const [from, to] of [
  ["phone", "otherPhone"],
  ["phone", "pc"],
  ["pc", "phone"],
] as const) {
  test(`files and a folder go directly from ${from} to ${to}`, async ({
    pc,
    phone,
    otherPhone,
    saveDir,
    scratch,
  }) => {
    test.skip(
      phoneIsFirefox && to === "phone",
      "From Chrome to Firefox it can take minutes (#146).",
    );
    const devices = { pc, phone, otherPhone };
    const [sender, receiver] = [devices[from], devices[to]];
    const { files, trip } = await makeAll(scratch);
    await sender.sendTo(receiver.name, "Directly");

    await sender.chooseFiles(files);
    const several = await receiver.accept("movie.mp4 and 1 more");
    expect(await unzip(several.path, scratch)).toEqual(await contentsOf(join(scratch, "files")));
    await expect(sender.transfer("movie.mp4 and 1 more")).toContainText(
      // The computer's page is called "Browser on …".
      new RegExp(`Everything arrived at .*${receiver.name}`),
    );

    const [movie = ""] = files;
    await sender.chooseFiles(movie);
    const one = await receiver.accept("movie.mp4");
    expect(await hashFile(one.path)).toBe(await hashFile(movie));

    await sender.chooseFolder(trip);
    const folder = await receiver.accept("Goa trip");
    expect(await unzip(folder.path, scratch)).toEqual(inFolder("Goa trip", await contentsOf(trip)));
    // The computer only introduced them.
    expect(await contentsOf(saveDir)).toEqual({});
  });
}
