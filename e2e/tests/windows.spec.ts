import { join } from "node:path";
import { Device } from "../support/device";
import { contentsOf, hashFile, makeFile } from "../support/files";
import { COMPUTER, expect, PIN, test } from "../support/test";

test("the Back button closes a window and stays on the page", async ({
  phone,
  server,
  scratch,
}) => {
  const { page } = phone;
  for (const name of ["Receive", "Settings", "Change computer"]) {
    await page.getByRole("button", { name }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(page.url()).toBe(`${server.address}/`);
  }
  // Closed another way, a window leaves nothing behind for Back.
  await page.getByRole("button", { name: "Settings" }).click();
  await phone.closeDialog();
  await page.getByRole("button", { name: "Receive" }).click();
  await expect(page.getByRole("dialog", { name: "Receive" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await phone.isReady();

  // Files that were chosen go nowhere then.
  await phone.askWho(await makeFile(scratch, "note.txt", 10));
  await page.getByRole("button", { name: "Another device" }).click();
  await expect(page.getByRole("img", { name: "QR code" })).toBeVisible();
  await page.getByRole("button", { name: "Show the devices that are here" }).click();
  await page.getByRole("button", { name: "Another device" }).click();
  await page.goBack();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(phone.transfer("note.txt")).toHaveCount(0);
  expect(page.url()).toBe(`${server.address}/`);
});

test("every window closes once, with Back, Escape and its button", async ({ phone, scratch }) => {
  const { page } = phone;
  const index = () =>
    page.evaluate(
      () =>
        (window as unknown as { navigation: { currentEntry: { index: number } } }).navigation
          .currentEntry.index,
    );
  const before = await index();
  const file = await makeFile(scratch, "note.txt", 10);
  const windows = ["Receive", "Settings", "Change computer", "Send"];
  const ways = [
    () => page.goBack(),
    () => page.keyboard.press("Escape"),
    () => page.getByRole("button", { name: "Close" }).click(),
  ];
  for (const name of windows) {
    for (const close of ways) {
      if (name === "Send") await phone.askWho(file);
      else await page.getByRole("button", { name, exact: true }).click();
      await page.waitForFunction(() => history.state?.window);
      await close();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await page.waitForFunction(() => !history.state?.window);
      await page.waitForTimeout(100); // a second step back would come late
      expect(await index(), name).toBe(before);
    }
  }
});

test("another computer opens next to this page, and gets this device's name", async ({
  phone,
  server,
  startOnAnotherComputer,
  scratch,
}) => {
  const { page } = phone;
  const args = ["--dir", join(scratch, "other"), "--port", "0", "--pin", PIN, "--name", "other-pc"];
  const other = await startOnAnotherComputer("serve", ...args, "--no-qr", "--no-discovery");
  const openOther = async () => {
    await page.getByRole("button", { name: "Change computer" }).click();
    await page.getByLabel("Or type its address").fill("banana");
    await page.getByRole("button", { name: "Open" }).click();
    await expect(page.getByText("That is not an address.")).toBeVisible();
    await page.getByLabel("Or type its address").fill(new URL(other.address).host);
    const opening = page.context().waitForEvent("page");
    await page.getByRole("button", { name: "Open" }).click();
    const tab = await opening;
    await expect(page.getByText("If nothing answers there, come back here")).toBeVisible();
    await phone.closeDialog();
    return tab;
  };
  const tab = await openOther();
  await expect(tab.getByLabel("This device’s name")).toHaveValue(phone.name);
  await tab.getByLabel("PIN").fill(PIN);
  await tab.getByRole("button", { name: "Connect" }).click();
  await expect(tab.getByText("Others see this device as")).toContainText(phone.name);
  await tab.close();

  const settings = await phone.openSettings();
  await expect(settings.getByText(/^Version \d+\.\d+\.\d+/)).toBeVisible();
  await settings.getByLabel("This device’s name").fill("Red phone");
  await settings.getByRole("button", { name: "Save" }).click();
  await expect(settings.getByText("Saved", { exact: true })).toBeVisible();
  await phone.closeDialog();
  const again = await openOther();
  // It is offered, not taken over: anyone can make such a link.
  await expect(again.getByText("Others see this device as")).toContainText(phone.name);
  await again.getByRole("button", { name: "Use it" }).click();
  await expect(again.getByText("Others see this device as")).toContainText("Red phone");
  await again.close();
  expect(page.url()).toBe(`${server.address}/`);
});

test("a phone sends through one computer, then through another", async ({
  // First, so that it stops last. The pages would complain about a computer that is gone.
  startOnAnotherComputer,
  phone,
  saveDir,
  newDevice,
  scratch,
}) => {
  const otherDir = join(scratch, "other");
  const args = ["--dir", otherDir, "--port", "0", "--pin", PIN, "--name", "other-pc"];
  const other = await startOnAnotherComputer("serve", ...args, "--no-qr", "--no-discovery");
  const tablet = await newDevice("phone", "Ravi’s tablet");
  await tablet.pair(other.address, PIN);

  await phone.page.getByRole("button", { name: "Change computer" }).click();
  await phone.page.getByLabel("Or type its address").fill(new URL(other.address).host);
  const opening = phone.page.context().waitForEvent("page");
  await phone.page.getByRole("button", { name: "Open" }).click();
  const there = new Device(await opening, phone.name);
  await there.page.getByLabel("PIN").fill(PIN);
  await there.page.getByRole("button", { name: "Connect" }).click();
  await there.isReady();
  await phone.closeDialog();

  const film = await makeFile(scratch, "film.mp4", 200_000);
  there.sendTo(tablet.name, "Through a computer");
  await there.chooseFiles(film);
  const got = await tablet.download(tablet.page.getByRole("link", { name: "Download" }));
  expect(await hashFile(got.path)).toBe(await hashFile(film));

  // The first one is still there, and nothing of this went through it.
  await phone.chooseFiles(await makeFile(scratch, "a.txt", 100));
  await expect(phone.transfer("a.txt")).toContainText(`Saved on ${COMPUTER}`);
  expect(Object.keys(await contentsOf(saveDir))).toEqual(["a.txt"]);

  // It asks for the PIN only once.
  await there.page.goto(other.address);
  await there.isReady();
  there.sendTo("other-pc");
  await there.chooseFiles(await makeFile(scratch, "b.txt", 100));
  await expect(there.transfer("b.txt")).toContainText("Saved on other-pc");
  expect(Object.keys(await contentsOf(otherDir))).toEqual(["b.txt"]);
});

test("a reload with a window open costs no extra Back", async ({ phone, server }) => {
  const { page } = phone;
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.reload();
  await phone.isReady();
  await expect.poll(() => page.evaluate(() => history.state)).toBeNull();
  expect(page.url()).toBe(`${server.address}/`);
  await page.goBack();
  expect(page.url()).toBe("about:blank");
});

test("a name in a link is only taken after a tap", async ({ start, scratch, newDevice }) => {
  const args = ["--dir", join(scratch, "open"), "--port", "0", "--no-pin", "--no-qr"];
  const server = await start("serve", ...args, "--no-discovery");
  const phone = await newDevice("phone", "Anna’s phone");
  const name = `a${"😀".repeat(50)}`;
  await phone.page.goto(`${server.address}/#name=${encodeURIComponent(name)}`);
  const own = phone.page.getByText("Others see this device as");
  await expect(own).toContainText("Android phone");
  await phone.page.getByRole("button", { name: "Use it" }).click();
  await expect(own).toContainText(`a${"😀".repeat(39)}`);
  await expect(phone.page.getByRole("button", { name: "Use it" })).toHaveCount(0);
});
