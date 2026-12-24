import { join } from "node:path";
import { COMPUTER, expect, PIN, test } from "../support/test";

test("the Back button closes a window and stays on the page", async ({ phone, server }) => {
  const { page } = phone;
  for (const name of ["Add device", "Settings", "Change computer"]) {
    await page.getByRole("button", { name }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(page.url()).toBe(`${server.address}/`);
  }
  // Closed another way, a window leaves nothing behind for Back.
  await page.getByRole("button", { name: "Settings" }).click();
  await phone.closeDialog();
  await page.getByRole("button", { name: "Add device" }).click();
  await expect(page.getByRole("dialog", { name: "Add device" })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await phone.isReady();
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
  await expect(page.getByRole("radio", { name: COMPUTER })).toBeChecked();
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
