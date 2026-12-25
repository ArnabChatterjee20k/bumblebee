import { join } from "node:path";
import { contentsOf, hashFile, inFolder, makeFile, makeFiles, unzip } from "../support/files";
import { PIN } from "../support/test";
import { expect, test } from "./test";

test("a file and a folder sent directly from a computer's browser end up in Downloads", async ({
  bare,
  server,
  newDevice,
  scratch,
}) => {
  // Not over the slow road: the computer has to see where the phone really is.
  await bare.pair(server.address, PIN);
  const laptop = await newDevice("computer", "Ravi’s laptop");
  await laptop.pair(server.address, PIN);
  const video = await makeFile(scratch, "video.mp4", 30_000_000);
  laptop.sendTo("Anna’s phone", "Directly");
  await laptop.chooseFiles(video);
  const card = bare.device.transfer("video.mp4");
  await card.getByRole("button", { name: "Accept", exact: true }).click();
  expect(await bare.hashDownload("video.mp4")).toBe(await hashFile(video));
  await expect(laptop.transfer("video.mp4")).toContainText("Everything arrived at Anna’s phone");
  await expect(card).toContainText("look for it in this phone’s Downloads");

  // Phones repeat names, and Chrome asks about another file with the same one (#221).
  const other = await makeFile(scratch, "video.mp4", 20_000_000);
  await laptop.page.getByRole("button", { name: "Remove from list" }).click();
  await bare.device.page.getByRole("button", { name: "Remove from list" }).click();
  await laptop.chooseFiles(other);
  await card.getByRole("button", { name: "Accept", exact: true }).click();
  await bare.find("Download file again?");
  await expect(card).toContainText("If the browser asks about it, choose “Download”.");
  await expect(card).toContainText("There may be a number after its name.");
  await bare.tap("Download");
  expect(await bare.hashDownload("video (1).mp4")).toBe(await hashFile(other));

  const trip = join(scratch, "Goa trip");
  await makeFiles(trip, { "beach.jpg": 300_000, "day 1/boat.mp4": 9_000_000 });
  await laptop.chooseFolder(trip);
  const folder = bare.device.transfer("Goa trip");
  await folder.getByRole("button", { name: "Accept", exact: true }).click();
  // Chrome asks before it keeps a zip that came over http, and the page can't see the answer (#150).
  await bare.find("File can’t be downloaded securely");
  expect(await bare.shell("ls /sdcard/Download")).toBe("video (1).mp4\nvideo.mp4");
  await expect(folder).toContainText("choose “Keep”");
  await expect(folder).not.toContainText("Saved");
  await expect(laptop.transfer("Goa trip")).toContainText("Everything arrived at Anna’s phone");
  await bare.tap("Keep");
  const zip = await bare.pullDownload("Goa trip.zip", scratch);
  expect(await unzip(zip, scratch)).toEqual(inFolder("Goa trip", await contentsOf(trip)));
});

test("a folder from Android's picker is sent directly", async ({
  bare,
  server,
  newDevice,
  scratch,
}) => {
  await bare.pair(server.address, PIN);
  const laptop = await newDevice("computer", "Ravi’s laptop");
  await laptop.pair(server.address, PIN);
  const trip = join(scratch, "Goa trip");
  await makeFiles(trip, { "beach.jpg": 300_000, "day 1/boat.mp4": 9_000_000 });
  await bare.adb("push", trip, "/sdcard/Pictures/");
  await bare.device.page.evaluate(() => {
    // Whether Chrome knows the dates, or says "now" at every look (#392).
    const look = async ({ target }: Event) => {
      const { files: chosen } = target as HTMLInputElement;
      if (!chosen) return; // who gets them is chosen after it
      const files = [...chosen];
      const read = () => files.map(({ size, lastModified }) => ({ size, lastModified }));
      const first = read();
      await new Promise((resolve) => setTimeout(resolve, 50));
      Object.assign(window, { looks: { now: Date.now(), first, second: read() } });
    };
    document.addEventListener("change", look, { capture: true });
  });
  // As long as the phone knows only the computer, the folder would go there without a question.
  await expect(bare.device.page.getByRole("button", { name: "Someone else" })).toHaveCount(0);
  bare.device.sendTo("Ravi’s laptop", "Directly");
  await bare.chooseFolder("Goa trip");
  const { path } = await laptop.accept("Goa trip");
  const looks = await bare.device.page.evaluate(() => (window as { looks?: unknown }).looks);
  expect(looks).toMatchObject({ first: [{}, {}], second: [{}, {}] });
  console.log(`Looked twice at the files: ${JSON.stringify(looks)}`);
  expect(await unzip(path, scratch)).toEqual(inFolder("Goa trip", await contentsOf(trip)));
  await expect(bare.device.transfer("Goa trip")).toContainText(
    "Everything arrived at Ravi’s laptop",
  );
});
