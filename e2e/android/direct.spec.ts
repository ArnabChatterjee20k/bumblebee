import { hashFile, makeFile } from "../support/files";
import { PIN } from "../support/test";
import { expect, test } from "./test";

test("a file sent directly from a computer's browser ends up in Downloads", async ({
  bare,
  server,
  newDevice,
  saveDir,
  scratch,
}) => {
  // Not over the slow road: the computer has to see where the phone really is.
  await bare.device.pair(server.address, PIN);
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
});
