import type { Device } from "../support/device";
import { CHUNK, hashFile, makeFile } from "../support/files";
import { expect, PIN, test } from "../support/test";

test.use({ connectionLossExpected: true });
// Browsers encrypt what they send directly, which takes a busy machine long with this much.
test.describe.configure({ timeout: 120_000 });

/** More than the sender may have on its way before it is stored. */
const PIECES = 16;
const SIZE = PIECES * CHUNK;
const ARRIVED = 3 * CHUNK;
const ARRIVED_PERCENT = Math.floor((ARRIVED / SIZE) * 100);
const FILM = "film.mp4";
/** Headers around the pieces. */
const OVERHEAD = 0.01 * SIZE;

/** Starts a transfer that stands still when a part of it has arrived. */
async function sendPart(from: Device, to: Device, film: string): Promise<void> {
  await from.stallDirectAfter(ARRIVED + CHUNK / 2);
  from.sendTo(to.name, "Directly");
  await from.chooseFiles(film);
  await to.transfer(FILM).getByRole("button", { name: "Accept" }).click();
  await expect.poll(() => to.progress(FILM), { timeout: 60_000 }).toBe(ARRIVED_PERCENT);
}

test("either side can pause a direct transfer", async ({ phone, otherPhone, scratch }) => {
  const film = await makeFile(scratch, FILM, SIZE);
  await sendPart(phone, otherPhone, film);
  const [sent, received] = [phone.transfer(FILM), otherPhone.transfer(FILM)];
  await sent.getByRole("button", { name: "Pause" }).click();
  await expect(sent).toContainText("Paused");
  await expect(received).toContainText("Paused");
  await received.getByRole("button", { name: "Resume" }).click();
  await expect(sent).toContainText("Sending.");

  await received.getByRole("button", { name: "Pause" }).click();
  await expect(sent).toContainText("Paused");
  const before = await phone.sentDirectly();
  // Little is on its way at any time, so pausing stops almost at once.
  expect(before).toBeLessThan(ARRIVED + CHUNK);
  await phone.letDirectGoOn();
  // Time enough for more to follow, if pausing did not work.
  await phone.page.waitForTimeout(500);
  expect(await phone.sentDirectly()).toBe(before);
  await expect(received).toContainText("Paused");

  const download = await otherPhone.download(received.getByRole("button", { name: "Resume" }));
  expect(await hashFile(download.path)).toBe(await hashFile(film));
  await expect(sent).toContainText("Everything arrived at Ravi’s phone");
});

test("a direct transfer goes on by itself after the receiver was offline", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  // Browsers take a while to notice that the other side is gone.
  test.slow();
  const film = await makeFile(scratch, FILM, SIZE);
  await otherPhone.slowDown(30_000_000);
  await sendPart(phone, otherPhone, film);
  const downloading = otherPhone.page.waitForEvent("download", { timeout: 90_000 });
  await otherPhone.goOffline();
  await expect(phone.transfer(FILM)).toContainText("Connection lost. Trying again…");
  await expect(otherPhone.transfer(FILM)).toContainText("Connection lost. Trying again…");
  const before = await phone.sentDirectly();
  await phone.letDirectGoOn();
  await otherPhone.goOnline();

  expect(await hashFile(await (await downloading).path())).toBe(await hashFile(film));
  await expect(phone.transfer(FILM)).toContainText("Everything arrived at Ravi’s phone");
  // What is stored on the phone is not sent again.
  expect((await phone.sentDirectly()) - before).toBeLessThan(SIZE - ARRIVED + OVERHEAD);
});

test("a direct transfer continues after the receiver reloaded the page", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const film = await makeFile(scratch, FILM, SIZE);
  await sendPart(phone, otherPhone, film);
  await otherPhone.page.reload();
  await expect(otherPhone.transfer(FILM)).toContainText("wants to send you");
  const before = await phone.sentDirectly();
  await phone.letDirectGoOn();
  const download = await otherPhone.accept(FILM);
  expect(await hashFile(download.path)).toBe(await hashFile(film));
  expect((await phone.sentDirectly()) - before).toBeLessThan(SIZE - ARRIVED + OVERHEAD);
});

test("a direct transfer continues when the sender chooses the same file after a reload", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const film = await makeFile(scratch, FILM, SIZE);
  await sendPart(phone, otherPhone, film);
  await phone.page.reload();
  await expect(otherPhone.transfer(FILM)).toContainText("they can choose the same files again");
  phone.sendTo(otherPhone.name, "Directly");
  const downloading = otherPhone.page.waitForEvent("download", { timeout: 90_000 });
  await phone.chooseFiles(film); // no second Accept
  expect(await hashFile(await (await downloading).path())).toBe(await hashFile(film));
  await expect(otherPhone.transfer(FILM)).toHaveCount(1);
  expect(await phone.sentDirectly()).toBeLessThan(SIZE - ARRIVED + OVERHEAD);
});

test("a sender who reloaded the page is told how to go on", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const film = await makeFile(scratch, FILM, SIZE);
  await sendPart(phone, otherPhone, film);
  await phone.page.reload();
  const sent = phone.transfer(FILM);
  await expect(sent).toContainText("Not finished. Choose the same files again to continue.");
  await phone.chooseAgain(await makeFile(scratch, "other.mp4", 1000), "Choose the same files");
  await expect(sent).toContainText("Those are different files.");
  const downloading = otherPhone.page.waitForEvent("download", { timeout: 90_000 });
  await phone.chooseAgain(film, "Choose the same files"); // no second Accept
  expect(await hashFile(await (await downloading).path())).toBe(await hashFile(film));
  await expect(sent).toHaveCount(1);
  await expect(sent).toContainText("Everything arrived at Ravi’s phone");
  expect(await phone.sentDirectly()).toBeLessThan(SIZE - ARRIVED + OVERHEAD);

  await phone.page.reload();
  await phone.isReady();
  await expect(sent).toHaveCount(0);
});

test("after a reload, unfinished files are not offered to someone else with the same name", async ({
  phone,
  server,
  newDevice,
  scratch,
}) => {
  const maria = await newDevice("phone", "Maria");
  await maria.pair(server.address, PIN);
  const film = await makeFile(scratch, FILM, SIZE);
  await sendPart(phone, maria, film);
  await phone.page.reload();
  const again = phone.page.getByRole("button", { name: "Choose the same files" });
  await expect(again).toBeVisible();
  await maria.leave();
  await expect(again).toHaveCount(0);
  await expect(phone.transfer(FILM)).toContainText("open bumblebee on Maria too");
  const other = await newDevice("computer", "Maria");
  await other.pair(server.address, PIN);
  // The one that is here. The other is away, so it is in the fold.
  const list = await phone.askWho(await makeFile(scratch, "note.txt", 10));
  await expect(list.locator(".target").filter({ hasText: /Maria.*Online/s })).toHaveCount(1);
  await phone.closeDialog();
  await expect(phone.transfer(FILM)).toContainText("Not finished.");
  await expect(again).toHaveCount(0);
});

test("unfinished files are not offered to a namesake before the computer says who it is", async ({
  phone,
  server,
  newDevice,
  scratch,
}) => {
  const maria = await newDevice("phone", "Maria");
  await maria.pair(server.address, PIN);
  await sendPart(phone, maria, await makeFile(scratch, FILM, SIZE));
  await phone.page.reload();
  const again = phone.page.getByRole("button", { name: "Choose the same files" });
  await expect(again).toBeVisible();
  await maria.leave();
  await expect(again).toHaveCount(0);

  await phone.page.evaluate(() => {
    const look = () => {
      if (document.body.textContent.includes("Choose the same files")) document.title = "offered";
    };
    new MutationObserver(look).observe(document.body, { subtree: true, childList: true });
  });
  // The introduction is faster than the computer's answer. Here it surely is.
  await phone.page.route("**/api/state", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue().catch(() => {});
  });
  const other = await newDevice("computer", "Maria");
  await other.pair(server.address, PIN);
  // The one that is here. The other is away, so it is in the fold.
  const list = await phone.askWho(await makeFile(scratch, "note.txt", 10));
  await expect(list.locator(".target").filter({ hasText: /Maria.*Online/s })).toHaveCount(1);
  await phone.closeDialog();
  await expect(again).toHaveCount(0);
  await expect(phone.page).not.toHaveTitle("offered");

  // Nor when the computer can't be asked.
  await other.leave();
  await phone.page.unroute("**/api/state");
  await phone.page.route("**/api/state", (route) => route.abort());
  await expect(phone.page.getByText(/Can’t reach/)).toBeVisible();
  await other.page.goBack();
  await other.isReady();
  await phone.page.waitForTimeout(1000);
  await expect(again).toHaveCount(0);
  await expect(phone.page).not.toHaveTitle("offered");
});

test("a device that comes back while the computer is away can be chosen by hand", async ({
  phone,
  server,
  newDevice,
  scratch,
}) => {
  const maria = await newDevice("phone", "Maria");
  await maria.pair(server.address, PIN);
  const film = await makeFile(scratch, FILM, SIZE);
  await sendPart(phone, maria, film);
  await phone.page.reload();
  const sent = phone.transfer(FILM);
  await expect(sent.getByRole("button", { name: "Choose the same files" })).toBeVisible();
  await maria.leave();
  await expect(sent).toContainText("open bumblebee on Maria too");
  await phone.page.route("**/api/state", (route) => route.abort());
  await expect(phone.page.getByText(/Can’t reach/)).toBeVisible();
  await maria.page.goBack();
  await maria.isReady();
  await expect(sent).toContainText(
    "To continue, choose the same files again under “Send”, then “Directly” and Maria.",
  );
  phone.sendTo("Maria", "Directly");
  await phone.chooseFiles(film);
  await maria.accept(FILM);
  await expect(sent).toHaveCount(1);
  await expect(sent).toContainText("Everything arrived at Maria");
  await phone.page.unroute("**/api/state");
  await expect(phone.page.getByText(/Can’t reach/)).toHaveCount(0);
  await expect(sent).toHaveCount(1);
});

test("what a page still holds after a reload is in the list and can be deleted", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  await sendPart(phone, otherPhone, await makeFile(scratch, FILM, SIZE));
  await phone.leave();
  await otherPhone.page.reload();
  const left = otherPhone.transfer(FILM);
  await expect(left).toContainText("Not finished.");
  await expect(left).toContainText("Anna’s phone can send the same files again.");
  await left.getByRole("button", { name: "Delete what arrived" }).click();
  await left.getByRole("button", { name: /^Delete .* MB\?$/ }).click();
  await expect(left).toHaveCount(0);
  await otherPhone.page.reload();
  await expect(otherPhone.page.getByText("Nothing here yet.")).toBeVisible();
  await otherPhone.page.waitForTimeout(1500);
  await expect(left).toHaveCount(0);
});

test("declining asks first when something of it is here", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const film = await makeFile(scratch, FILM, SIZE);
  await sendPart(phone, otherPhone, film);
  const received = otherPhone.transfer(FILM);
  await phone.transfer(FILM).getByRole("button", { name: "Cancel" }).click();
  await phone.page.getByRole("button", { name: "Stop sending?" }).click();
  await expect(received).toContainText("Cancelled. Anna’s phone can send the same files again");
  await phone.chooseFiles(film);
  await expect(received).toContainText("of it is here already");
  await received.getByRole("button", { name: "Decline" }).click();
  await expect(received).toContainText("What this page already has of it is deleted.");
  await received.getByRole("button", { name: "No", exact: true }).click();
  await expect(received).toContainText("of it is here already");
  await received.getByRole("button", { name: "Decline" }).click();
  await received.getByRole("button", { name: "Decline and delete?" }).click();
  await expect(phone.transfer(FILM)).toContainText("said no");
  await expect(received).toContainText("Declined");
  await expect(received.getByRole("button", { name: "Remove from list" })).toBeVisible();
});

test("the copy of a finished download is in the list after a reload", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  phone.sendTo(otherPhone.name, "Directly");
  await phone.chooseFiles(await makeFile(scratch, "note.txt", 2000));
  await otherPhone.accept("note.txt");
  await expect(phone.transfer("note.txt")).toContainText("Everything arrived at Ravi’s phone");
  await otherPhone.page.reload();
  const copy = otherPhone.transfer("note.txt");
  await expect(copy).toContainText("This browser still has a copy of 2.0 KB");
  await copy.getByRole("button", { name: "Delete the copy" }).click();
  await copy.getByRole("button", { name: "Delete 2.0 KB?" }).click();
  await expect(copy).toHaveCount(0);
});

test("without a computer that knows the devices, the person says who goes on receiving", async ({
  start,
  newDevice,
  scratch,
}) => {
  const { address } = await start("introduce", "--port", "0");
  const phones: Device[] = [];
  for (const name of ["Anna’s phone", "Ravi’s phone"]) {
    const device = await newDevice("phone", name);
    await device.page.goto(address);
    await device.isReady();
    const settings = await device.openSettings();
    await settings.getByLabel("This device’s name").fill(name);
    await settings.getByRole("button", { name: "Save" }).first().click();
    await device.closeDialog();
    phones.push(device);
  }
  const [from, to] = phones as [Device, Device];
  const film = await makeFile(scratch, FILM, SIZE);
  await from.stallDirectAfter(ARRIVED + CHUNK / 2);
  from.sendTo(to.name);
  await from.chooseFiles(film);
  await to.transfer(FILM).getByRole("button", { name: "Accept" }).click();
  await expect.poll(() => to.progress(FILM), { timeout: 60_000 }).toBe(ARRIVED_PERCENT);
  await from.page.reload();
  const sent = from.transfer(FILM);
  await expect(sent).toContainText(
    "To continue, choose the same files again under “Send”, then Ravi’s phone.",
  );
  from.sendTo(to.name);
  const downloading = to.page.waitForEvent("download", { timeout: 90_000 });
  await from.chooseFiles(film); // no second Accept
  expect(await hashFile(await (await downloading).path())).toBe(await hashFile(film));
  await expect(sent).toHaveCount(1);
  await expect(sent).toContainText("Everything arrived at Ravi’s phone");
  expect(await from.sentDirectly()).toBeLessThan(SIZE - ARRIVED + OVERHEAD);
});

test("a direct transfer goes on in the list after the sender connected again", async ({
  pc,
  phone,
  otherPhone,
  scratch,
}) => {
  // The whole file goes over the network after the wait for the new connection.
  test.slow();
  const film = await makeFile(scratch, FILM, SIZE);
  await sendPart(phone, otherPhone, film);
  const row = (await pc.openSettings()).getByRole("listitem", { name: phone.name });
  await row.getByRole("button", { name: "Forget" }).click();
  await row.getByRole("button", { name: "Forget it?" }).click();
  await phone.page.getByLabel("PIN").fill(PIN);
  await phone.page.getByRole("button", { name: "Connect" }).click();
  await phone.isReady();
  const sent = phone.transfer(FILM);
  await expect(sent).toHaveCount(1);
  await expect(sent.getByRole("button", { name: "Cancel" })).toBeVisible();
  await phone.letDirectGoOn();
  await expect(sent).toContainText("Everything arrived at Ravi’s phone", { timeout: 60_000 });
  await expect(sent).toHaveCount(1);
});
