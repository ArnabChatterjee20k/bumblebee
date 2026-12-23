import { hashFile, makeFile } from "../support/files";
import { COMPUTER, expect, PIN, test } from "../support/test";

test("a wrong PIN is refused in words, the right one works", async ({ server, newDevice }) => {
  const phone = await newDevice("phone", "Anna’s phone");
  await phone.page.goto(server.address);
  await expect(phone.page.getByRole("heading", { name: `Connect to ${COMPUTER}` })).toBeVisible();
  // As on a real phone: plain http on a network address, where browsers offer less.
  expect(await phone.page.evaluate(() => isSecureContext)).toBe(server.address.includes("127."));
  await phone.page.getByLabel("PIN").fill("1111");
  await phone.page.getByRole("button", { name: "Connect" }).click();
  await expect(phone.page.getByRole("alert")).toHaveText(/PIN/);
  await expect(phone.page.getByRole("heading", { name: "Send to" })).toHaveCount(0);
  await phone.pair(server.address, PIN);

  await phone.page.reload();
  await phone.isReady();
  await expect(phone.page.getByText("Others see this device as")).toContainText("Anna’s phone");
});

test("the links in the terminal connect without a PIN and leave no trace", async ({
  server,
  pc,
  newDevice,
}) => {
  const phone = await newDevice("phone", "Anna’s phone");
  await phone.page.goto(server.joinLink);
  await phone.isReady();
  for (const { page } of [phone, pc]) expect(new URL(page.url()).hash).toBe("");

  // Only the computer itself may change the PIN or see the other devices.
  const onPhone = await phone.openSettings();
  await expect(onPhone.getByRole("heading", { name: "Connected devices" })).toHaveCount(0);
  await expect(onPhone.getByLabel(`PIN to connect to ${COMPUTER}`)).toHaveCount(0);
  const onPc = await pc.openSettings();
  await expect(onPc.getByLabel(`PIN to connect to ${COMPUTER}`)).toHaveValue(PIN);

  const row = onPc.getByRole("listitem");
  await row.getByRole("button", { name: "Forget" }).click();
  await row.getByRole("button", { name: "Forget it?" }).click();
  await expect(phone.page.getByLabel("PIN")).toBeVisible();
});

test("two devices meet with a code and send without a computer in between", async ({
  start,
  newDevice,
  scratch,
}) => {
  const introducer = await start("introduce", "--port", "0");
  const phone = await newDevice("phone", "Anna’s phone");
  const laptop = await newDevice("computer", "Ravi’s laptop");
  for (const device of [phone, laptop]) {
    await device.page.goto(introducer.address);
    await device.isReady();
    const settings = await device.openSettings();
    await settings.getByLabel("This device’s name").fill(device.name);
    await settings.getByRole("button", { name: "Save" }).click();
    await expect(settings.getByText("Saved", { exact: true })).toBeVisible();
    await device.closeDialog();
  }

  await laptop.page.getByRole("button", { name: "Add device" }).click();
  const invitation = laptop.page.getByRole("dialog", { name: "Add device" });
  const code = invitation.getByText(/^\d{3} \d{3}$/);
  await phone.page.getByRole("button", { name: "Add device" }).click();
  const answer = phone.page.getByLabel("Code from the other device");
  await answer.fill("000 000");
  await phone.page.getByRole("button", { name: "Connect" }).click();
  await expect(phone.page.getByRole("dialog").getByText(/code/i).last()).toBeVisible();
  await answer.fill(await code.innerText());
  await phone.page.getByRole("button", { name: "Connect" }).click();
  await expect(phone.page.getByText("Connected. You can close this now.")).toBeVisible();
  await phone.closeDialog();
  await laptop.closeDialog();

  // Remembered, also after both pages were opened again.
  for (const [device, other] of [
    [phone, laptop],
    [laptop, phone],
  ] as const) {
    await device.page.reload();
    const settings = await device.openSettings();
    await expect(settings.getByRole("listitem", { name: other.name })).toBeVisible();
    await device.closeDialog();
  }

  const photo = await makeFile(scratch, "photo.jpg", 3_000_000);
  await phone.sendTo(laptop.name);
  await phone.chooseFiles(photo);
  const download = await laptop.accept("photo.jpg");
  expect(await hashFile(download.path)).toBe(await hashFile(photo));
  await expect(phone.transfer("photo.jpg")).toContainText("Ravi’s laptop has it");
});
