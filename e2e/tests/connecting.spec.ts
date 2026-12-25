import { join } from "node:path";
import { contentsOf, hashFile, makeFile } from "../support/files";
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
  await expect(phone.page.getByRole("button", { name: "Choose files" })).toHaveCount(0);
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

  await laptop.page.getByRole("button", { name: "Receive" }).click();
  await laptop.page.getByRole("button", { name: "Show a code for the other device" }).click();
  const invitation = laptop.page.getByRole("dialog", { name: "Receive" });
  const code = invitation.getByText(/^\d{3} \d{3}$/);
  await phone.page.getByRole("button", { name: "Receive" }).click();
  const answer = phone.page.getByLabel("Code from the other device");
  await answer.fill("000 000");
  await phone.page.getByRole("button", { name: "Connect" }).click();
  await expect(phone.page.getByRole("dialog").getByText(/code/i).last()).toBeVisible();
  await answer.fill(await code.innerText());
  await phone.page.getByRole("button", { name: "Connect" }).click();
  // Both are told, and nobody can try the used code again.
  await expect(phone.page.getByText("Connected. The files show up here.")).toBeVisible();
  await expect(laptop.page.getByText("Connected to Anna’s phone.")).toBeVisible();
  await expect(code).toHaveCount(0);
  await expect(invitation.getByRole("img")).toHaveCount(0);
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
  phone.sendTo(laptop.name);
  await phone.chooseFiles(photo);
  const download = await laptop.accept("photo.jpg");
  expect(await hashFile(download.path)).toBe(await hashFile(photo));
  await expect(phone.transfer("photo.jpg")).toContainText("Everything arrived at Ravi’s laptop");
});

test("a forgotten phone stays away until someone connects it again", async ({
  server,
  pc,
  newDevice,
}) => {
  const phone = await newDevice("phone", "Anna’s phone");
  // The code was scanned a second time while the phone was already connected.
  for (let i = 0; i < 2; i++) {
    await phone.leave();
    await phone.page.goto(server.joinLink);
    await phone.isReady();
  }
  await pc.forgetOther();
  await expect(phone.page.getByLabel("PIN")).toBeVisible();
  // Long enough to have connected again by itself.
  for (let i = 0; i < 3; i++) await pc.page.waitForResponse(/\/api\/state$/);
  await expect(phone.page.getByLabel("PIN")).toBeVisible();
  await phone.leave();
  await phone.page.goto(server.joinLink);
  await phone.isReady();
});

test("without a PIN, a forgotten phone asks before it connects again", async ({
  start,
  saveDir,
  newDevice,
}) => {
  const args = ["--dir", saveDir, "--port", "0", "--no-pin", "--no-qr", "--no-discovery"];
  const server = await start("serve", ...args);
  const pc = await newDevice("computer", COMPUTER);
  await pc.page.goto(server.ownerLink);
  const phone = await newDevice("phone", "Anna’s phone");
  await phone.page.goto(server.address);
  await phone.isReady();
  await phone.page.reload();
  await phone.isReady();
  await pc.forgetOther();
  const connect = phone.page.getByRole("button", { name: "Connect" });
  await expect(connect).toBeVisible();
  for (let i = 0; i < 3; i++) await pc.page.waitForResponse(/\/api\/state$/);
  await connect.click();
  await phone.isReady();
});

test("who connected without a PIN enters it once when there is one", async ({
  start,
  saveDir,
  scratch,
  newDevice,
}) => {
  const args = ["--dir", saveDir, "--port", "0", "--name", COMPUTER, "--no-qr", "--no-discovery"];
  const open = await start("serve", ...args, "--no-pin");
  const phone = await newDevice("phone", "Anna’s phone");
  await phone.page.goto(open.address);
  await phone.isReady();
  const name = await phone.page.locator(".own-name strong").textContent();
  await phone.chooseFiles(await makeFile(scratch, "note.txt", 12));
  await expect(phone.transfer("note.txt")).toContainText("Saved on");
  await phone.leave();
  await open.kill();

  // Another port, where the browser itself remembers nothing but the session.
  const strict = await start("serve", ...args, "--pin", PIN);
  await phone.page.goto(strict.address);
  await expect(phone.page.getByText("asks for a PIN now")).toBeVisible();
  await expect(phone.page.getByLabel("This device’s name")).toHaveValue(name ?? "");
  await phone.page.getByLabel("PIN").fill(PIN);
  await phone.page.getByRole("button", { name: "Connect" }).click();
  await phone.isReady();
  await expect(phone.page.locator(".own-name strong")).toHaveText(name ?? "");
  await expect(phone.transfer("note.txt")).toBeVisible();
  await phone.page.reload();
  await phone.isReady();
});

test("the settings say who has to enter a new PIN, and it is so", async ({
  start,
  saveDir,
  newDevice,
}) => {
  const args = ["--dir", saveDir, "--port", "0", "--name", COMPUTER, "--no-qr", "--no-discovery"];
  const server = await start("serve", ...args, "--no-pin");
  const pc = await newDevice("computer", COMPUTER);
  await pc.page.goto(server.ownerLink);
  const phone = await newDevice("phone", "Anna’s phone");
  await phone.page.goto(server.address);
  await phone.isReady();

  const settings = await pc.openSettings();
  const pin = settings.getByLabel(`PIN to connect to ${COMPUTER}`);
  await pin.fill(PIN);
  await pin.press("Enter");
  await expect(settings).toContainText(
    "New devices have to enter it, and those that came without one. The others stay connected.",
  );
  await phone.page.getByLabel("PIN").fill(PIN);
  await phone.page.getByRole("button", { name: "Connect" }).click();
  await phone.isReady();

  // Now it came with a PIN, and stays when that changes.
  await pin.fill("864209");
  await pin.press("Enter");
  await expect(settings.getByRole("button", { name: "Turn off PIN" })).toBeVisible();
  await phone.page.reload();
  await phone.isReady();
  await pc.isReady();
});

test("a damaged link asks for the PIN", async ({ server, newDevice }) => {
  const phone = await newDevice("phone", "Anna’s phone");
  await phone.page.goto(`${server.address}/#join=%`);
  await expect(phone.page.getByRole("alert")).toContainText("no longer works");
  await expect(phone.page.getByLabel("PIN")).toBeVisible();
});

test("no address is offered that only works on this computer", async ({
  server,
  pc,
  newDevice,
}) => {
  const browser = await newDevice("computer", "Second browser");
  await browser.pair(`http://localhost:${server.port}`, PIN);
  await browser.page.getByRole("button", { name: "Receive" }).click();
  const dialog = browser.page.getByRole("dialog", { name: "Receive" });
  await dialog.getByRole("button", { name: "Show a code for the other device" }).click();
  await expect(dialog).toContainText("Look at the window where bumblebee runs");
  await expect(dialog.getByRole("img")).toHaveCount(0);
  await expect(dialog).not.toContainText("localhost");

  // The owner's page knows a good one.
  await pc.page.getByRole("button", { name: "Receive" }).click();
  await pc.page.getByRole("button", { name: "Show a code for the other device" }).click();
  await expect(pc.page.getByRole("dialog").getByRole("img")).toBeVisible();
});

test("another save folder disconnects nobody", async ({ start, saveDir, scratch, newDevice }) => {
  const options = ["--name", COMPUTER, "--no-qr", "--no-discovery"];
  const before = await start("serve", "--dir", saveDir, "--port", "0", ...options);
  const phone = await newDevice("phone", "Anna’s phone");
  await phone.page.goto(before.joinLink);
  await phone.isReady();
  await phone.leave();
  await before.kill();

  const other = join(scratch, "other");
  const port = String(before.port);
  const after = await start("serve", "--dir", other, "--port", port, ...options);
  await phone.page.goto(after.address);
  await phone.isReady();
  await phone.chooseFiles(await makeFile(scratch, "note.txt", 12));
  await expect(phone.page.getByRole("listitem")).toContainText("Saved on");
  expect(Object.keys(await contentsOf(other))).toEqual(["note.txt"]);
});

test("a PIN may have letters", async ({ start, saveDir, newDevice }) => {
  const args = ["--dir", saveDir, "--port", "0", "--pin", "bees", "--no-qr", "--no-discovery"];
  const server = await start("serve", ...args);
  const phone = await newDevice("phone", "Anna’s phone");
  await phone.page.goto(server.address);
  // The number keypad has no letters.
  await expect(phone.page.getByLabel("PIN")).not.toHaveAttribute("inputmode");
  await expect(phone.page.getByLabel("PIN")).toHaveAttribute("autocorrect", "off");
  await phone.pair(server.address, "bees");
});

test("a known device that comes back does not take the code off the screen", async ({
  start,
  newDevice,
  scratch,
}) => {
  const { address } = await start("introduce", "--port", "0");
  const phone = await newDevice("phone", "Anna’s phone");
  const laptop = await newDevice("computer", "Ravi’s laptop");
  for (const { page } of [phone, laptop]) await page.goto(address);
  const openInvitation = async () => {
    await phone.page.getByRole("button", { name: "Receive" }).click();
    await phone.page.getByRole("button", { name: "Show a code for the other device" }).click();
    return phone.page.getByRole("dialog").getByText(/^\d{3} \d{3}$/);
  };
  await laptop.page.getByRole("button", { name: "Receive" }).click();
  const code = await (await openInvitation()).innerText();
  await laptop.page.getByLabel("Code from the other device").fill(code);
  await laptop.page.getByRole("button", { name: "Connect", exact: true }).click();
  const connected = phone.page.getByText("Connected to");
  await expect(connected).toBeVisible();
  await phone.closeDialog();

  await laptop.leave();
  // Also when this page was opened again in the meantime.
  await phone.page.reload();
  const shown = await openInvitation();
  await expect(shown).toBeVisible();
  await laptop.page.goto(address);
  await laptop.isReady();
  // Each sees the other.
  await (await laptop.openChooser()).setFiles(await makeFile(scratch, "note.txt", 10));
  const dialog = laptop.page.getByRole("dialog", { name: "Send" });
  const isHere = dialog.getByRole("button", { name: "Show the devices that are here" });
  await expect(dialog.getByRole("heading", { name: "Who gets it?" }).or(isHere)).toBeVisible();
  await phone.page.waitForTimeout(500);
  await expect(connected).toHaveCount(0);
  await expect(shown).toBeVisible();
});
