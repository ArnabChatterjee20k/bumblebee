import { join } from "node:path";
import { contentsOf, hashFile, inFolder, makeFile, makeFiles, unzip } from "../support/files";
import { PIN } from "../support/test";
import { wait } from "./phone";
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
  await laptop.sendTo("Anna’s phone", "Directly");
  await laptop.chooseFiles(video);
  const card = bare.device.transfer("video.mp4");
  await card.getByRole("button", { name: "Accept", exact: true }).click();
  expect(await bare.hashDownload("video.mp4")).toBe(await hashFile(video));
  await expect(laptop.transfer("video.mp4")).toContainText("Anna’s phone has it");
  await expect(card).toContainText("Saved on this device");

  const trip = join(scratch, "Goa trip");
  await makeFiles(trip, { "beach.jpg": 300_000, "day 1/boat.mp4": 9_000_000 });
  await laptop.chooseFolder(trip);
  const folder = bare.device.transfer("Goa trip");
  await folder.getByRole("button", { name: "Accept", exact: true }).click();
  await wait(8000);
  console.log(
    `--- before Keep: phone\n${await folder.innerText()}\n--- laptop\n${await laptop.transfer("Goa trip").innerText()}`,
  );
  console.log(await bare.readScreen(), await bare.shell("ls -la /sdcard/Download"));
  await bare.tap("Keep");
  const zip = await bare.pullDownload("Goa trip.zip", scratch);
  expect(await unzip(zip, scratch)).toEqual(inFolder("Goa trip", await contentsOf(trip)));
});
