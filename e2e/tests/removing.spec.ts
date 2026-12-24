import { join } from "node:path";
import { contentsOf, hashFile, makeFile } from "../support/files";
import { COMPUTER, expect, PIN, serveArgs, test } from "../support/test";

test.describe(() => {
  test.use({ connectionLossExpected: true });

  test("taking back an offer says that the files stay, and they do", async ({
    start,
    newDevice,
    scratch,
  }) => {
    const song = await makeFile(join(scratch, "music"), "song.mp3", 1000);
    const before = await hashFile(song);
    const offering = await start("send", song, ...serveArgs(join(scratch, "received")));
    const pc = await newDevice("computer", COMPUTER);
    await pc.page.goto(offering.ownerLink);
    await pc.isReady();
    const card = pc.transfer("song.mp3");
    await card.getByRole("button", { name: "Stop offering" }).click();
    await expect(card).not.toContainText("Delete");
    await expect(card).toContainText(`Nothing is deleted. The files stay on ${COMPUTER}.`);
    await card.getByRole("button", { name: "Stop offering?" }).click();
    // `bumblebee send` stops when nothing is offered any more.
    await expect(pc.page.getByText(/Can’t reach/)).toBeVisible();
    expect(await contentsOf(join(scratch, "music"))).toEqual({ "song.mp3": before });
  });
});

test("everyone includes who connects later, and the sender is told before and after", async ({
  phone,
  otherPhone,
  server,
  newDevice,
  scratch,
}) => {
  await otherPhone.isReady();
  await phone.sendTo("Everyone");
  const row = phone.page.locator("label", {
    has: phone.page.getByRole("radio", { name: "Everyone" }),
  });
  await expect(row).toContainText("All devices, also ones that connect later");
  await phone.chooseFiles(await makeFile(scratch, "song.mp3", 1000));
  const sent = phone.transfer("song.mp3");
  await expect(sent).toContainText("also ones that connect later, until you remove it.");

  const later = await newDevice("phone", "Mia’s phone");
  await later.pair(server.address, PIN);
  await expect(later.page.getByText("sent you song.mp3").first()).toBeVisible();
  await sent.getByRole("button", { name: "Remove" }).click();
  await sent.getByRole("button", { name: "Delete for everyone?" }).click();
  await expect(later.page.getByText("song.mp3")).toHaveCount(0);
});

test("everyone is told which copy is deleted", async ({ phone, otherPhone, pc, scratch }) => {
  await phone.sendTo("Everyone");
  await phone.chooseFiles(await makeFile(scratch, "song.mp3", 1000));
  const sent = phone.transfer("song.mp3");
  await sent.getByRole("button", { name: "Remove" }).click();
  await expect(sent).toContainText(
    `Deletes the copy on ${COMPUTER}. The files on this device stay.`,
  );
  await sent.getByRole("button", { name: "No", exact: true }).click();

  const received = pc.transfer("song.mp3");
  await received.getByRole("button", { name: "Not now" }).click();
  await received.getByRole("button", { name: "Remove" }).click();
  await expect(received).toContainText(
    `Deletes the copy on ${COMPUTER}. What was downloaded stays.`,
  );

  const row = (await pc.openSettings()).getByRole("listitem", { name: phone.name });
  await row.getByRole("button", { name: "Forget" }).click();
  await expect(row).toContainText("It has to connect again.");
  await row.getByRole("button", { name: "Forget it?" }).click();
  await expect(row).toHaveCount(0);
  await pc.closeDialog();
  // As the settings said.
  await expect(received).toHaveCount(0);
  await expect(otherPhone.transfer("song.mp3")).toHaveCount(0);
});

test("a double tap only asks, and the keyboard answers at once", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  await phone.sendTo(otherPhone.name, "Through a computer");
  await phone.chooseFiles(await makeFile(scratch, "song.mp3", 1000));
  const sent = phone.transfer("song.mp3");
  await phone.doubleTap(sent.getByRole("button", { name: "Remove" }));
  const answer = sent.getByRole("button", { name: "Delete for everyone?" });
  await expect(answer).toBeVisible();
  const { path } = await otherPhone.download(
    otherPhone.page.getByRole("link", { name: "Download" }),
  );
  expect(await hashFile(path)).toBe(await hashFile(join(scratch, "song.mp3")));
  await answer.tap();
  await expect(sent).toHaveCount(0);

  await phone.chooseFiles(await makeFile(scratch, "film.mp4", 1000));
  const film = phone.transfer("film.mp4");
  await film.getByRole("button", { name: "Remove" }).focus();
  await phone.page.keyboard.press("Enter");
  await phone.page.keyboard.press("Enter");
  await expect(film).toHaveCount(0);
});
