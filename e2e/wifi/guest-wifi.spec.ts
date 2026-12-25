import { hashFile, makeFile } from "../support/files";
import { expect, test } from "../support/wifi-test";

test.use({ guestWifi: true, connectionLossExpected: true });

test("phones that can't reach each other are told to use a computer, and that works", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const song = await makeFile(scratch, "song.mp3", 5_000_000);
  phone.sendTo(otherPhone.name, "Directly");
  await phone.chooseFiles(song);
  const card = phone.transfer("song.mp3");
  // The page tries for 20 seconds before it gives up.
  await expect(card).toContainText("The devices could not reach each other.", { timeout: 40_000 });
  await expect(card).toContainText("guest Wi-Fi");
  await expect(card).toContainText("use a computer running bumblebee");
  await expect(card).toContainText("Nearby devices");
  await card.getByText("Details for a problem report").click();
  await expect(card).toContainText("For files");
  await expect(otherPhone.transfer("song.mp3")).toHaveCount(0);

  phone.sendTo(otherPhone.name, "Through a computer");
  await phone.chooseFiles(song);
  const link = otherPhone.transfer("song.mp3").getByRole("link", { name: "Download", exact: true });
  expect(await hashFile((await otherPhone.download(link)).path)).toBe(await hashFile(song));
});
