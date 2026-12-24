import type { Page, Request } from "@playwright/test";
import type { Device } from "../support/device";
import { contentsOf, hashFile, makeFile } from "../support/files";
import { COMPUTER, expect, PIN, test } from "../support/test";

test.use({ connectionLossExpected: true });

const chooseFiles = ({ page }: Device) => page.getByRole("button", { name: "Choose files" });

test("files for a device that left go to nobody until someone is chosen again", async ({
  start,
  newDevice,
  scratch,
}) => {
  const { address } = await start("introduce", "--port", "0");
  const devices: Device[] = [];
  for (const name of ["Anna", "Bob", "Cem"]) {
    const device = await newDevice("phone", name);
    await device.page.goto(address);
    const settings = await device.openSettings();
    await settings.getByLabel("This device’s name").fill(name);
    await settings.getByRole("button", { name: "Save" }).click();
    await expect(settings.getByText("Saved", { exact: true })).toBeVisible();
    await device.closeDialog();
    devices.push(device);
  }
  const [anna, bob, cem] = devices as [Device, Device, Device];
  const letter = await makeFile(scratch, "letter.txt", 1000);

  await cem.sendTo("Bob");
  const chooser = await cem.openChooser();
  await bob.leave();
  await expect(chooseFiles(cem)).toBeDisabled();
  await chooser.setFiles(letter);
  await expect(cem.page.getByRole("alert")).toContainText("Nothing was sent");
  await expect(
    cem.page.getByText("Bob is no longer connected. Choose who to send to."),
  ).toBeVisible();
  await expect(cem.transfer("letter.txt")).toHaveCount(0);

  // Someone called Bob is there. Nothing shows that it is the same device, so the page asks.
  await bob.page.goto(address);
  const newBob = cem.page.getByRole("radio", { name: "Bob" });
  await expect(
    cem.page.getByText("The connection to Bob was interrupted. Tap Bob again to send files there."),
  ).toBeVisible();
  await expect(cem.page.getByText("no longer connected")).toHaveCount(0);
  await expect(newBob).not.toBeChecked();
  await expect(chooseFiles(cem)).toBeDisabled();
  await newBob.check();
  await cem.chooseFiles(letter);
  const { path } = await bob.accept("letter.txt");
  expect(await hashFile(path)).toBe(await hashFile(letter));
  await expect(anna.transfer("letter.txt")).toHaveCount(0);
});

test("files meant to go directly never go through the computer", async ({
  server,
  phone,
  otherPhone,
  saveDir,
  scratch,
}) => {
  const letter = await makeFile(scratch, "letter.txt", 1000);
  let uploads = 0;
  phone.page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/transfers")) uploads++;
  });
  await phone.sendTo(otherPhone.name, "Directly");
  const chooser = await phone.openChooser();
  await otherPhone.leave();
  await expect(chooseFiles(phone)).toBeDisabled();
  await chooser.setFiles(letter);
  await expect(phone.page.getByRole("alert")).toContainText("Nothing was sent");
  const directly = phone.page.getByRole("radio", { name: "Directly" });
  await expect(directly).toBeChecked();

  await otherPhone.page.goto(server.address);
  await expect(chooseFiles(phone)).toBeEnabled();
  await expect(directly).toBeChecked();
  await phone.chooseFiles(letter);
  await otherPhone.accept("letter.txt");
  expect(uploads).toBe(0);
  expect(await contentsOf(saveDir)).toEqual({});

  // Unless the person says so.
  await otherPhone.leave();
  await expect(chooseFiles(phone)).toBeDisabled();
  await phone.page.getByRole("radio", { name: "Through a computer" }).check();
  await phone.chooseFiles(letter);
  await expect(
    phone.page.getByRole("listitem").filter({ hasText: "can download it now, or later" }),
  ).toBeVisible();
  expect(uploads).toBe(1);
});

test("a chosen device that was removed says so, and files wait for a new choice", async ({
  pc,
  phone,
  newDevice,
  server,
  scratch,
}) => {
  const guest = await newDevice("phone", "Guest");
  await guest.page.goto(server.joinLink);
  await guest.isReady();
  const settings = await guest.openSettings();
  await settings.getByLabel("This device’s name").fill("Guest");
  await settings.getByRole("button", { name: "Save" }).click();
  await guest.closeDialog();

  await phone.sendTo("Guest");
  const chooser = await phone.openChooser();
  const row = (await pc.openSettings()).getByRole("listitem", { name: "Guest" });
  await row.getByRole("button", { name: "Forget" }).click();
  await row.getByRole("button", { name: "Forget it?" }).click();

  await expect(phone.page.getByText("Guest was removed from the list.")).toBeVisible();
  await expect(phone.page.getByRole("radio", { name: "Guest" })).toHaveCount(0);
  await chooser.setFiles(await makeFile(scratch, "letter.txt", 1000));
  await expect(phone.page.getByRole("alert")).toContainText("Nothing was sent");
  await expect(phone.transfer("letter.txt")).toHaveCount(0);
  await phone.sendTo(COMPUTER);
  await expect(chooseFiles(phone)).toBeEnabled();
  await expect(phone.page.getByText("was removed")).toHaveCount(0);
});

test("the chosen row looks the same with the mouse on it", async ({ pc, phone }) => {
  await phone.isReady();
  const radio = pc.page.getByRole("radio", { name: phone.name });
  const row = pc.page.locator(".target").filter({ has: radio });
  const background = () => row.evaluate((element) => getComputedStyle(element).backgroundColor);
  await radio.check();
  await pc.page.mouse.move(0, 0);
  const without = await background();
  await row.hover();
  expect(await background()).toBe(without);
});

test("the choice is still there after a reload, and nobody is chosen on the computer before", async ({
  pc,
  phone,
  otherPhone,
}) => {
  await expect(pc.page.getByRole("radio", { name: phone.name })).toBeVisible();
  await expect(pc.page.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(pc.page.getByText("First choose who gets the files.")).toBeVisible();
  await expect(chooseFiles(pc)).toBeDisabled();

  await pc.sendTo(otherPhone.name, "Directly");
  await expect(chooseFiles(pc)).toHaveAccessibleDescription(`To ${otherPhone.name}, directly`);
  await pc.page.reload();
  await expect(pc.page.getByRole("radio", { name: otherPhone.name })).toBeChecked();
  await expect(pc.page.getByRole("radio", { name: "Directly" })).toBeChecked();
});

test("a device chosen before the computer listed it is still chosen after a reload", async ({
  pc,
  server,
  newDevice,
}) => {
  // The introduction is faster than the next question to the computer. Here it surely is.
  await pc.page.route("**/api/state", (route) => route.abort());
  const guest = await newDevice("phone", "Guest");
  await guest.pair(server.address, PIN);
  const radio = pc.page.getByRole("radio", { name: "Guest" });
  await radio.check();
  // Both ways are there from the start, and nobody chose the direct one.
  const through = pc.page.getByRole("radio", { name: "Through a computer" });
  await expect(through).toBeChecked();
  await pc.page.unroute("**/api/state");
  await pc.page.waitForResponse(/\/api\/state$/);
  await expect(through).toBeChecked();
  await pc.page.reload();
  await expect(radio).toBeChecked();
});

test("after a reload nothing can be sent until the computer has answered", async ({
  phone,
  otherPhone,
}) => {
  await phone.sendTo(otherPhone.name, "Through a computer");
  await phone.page.route("**/api/state", (route) => route.abort());
  let introductions = 0;
  phone.page.on("websocket", () => introductions++);
  await phone.page.reload();
  await expect(phone.page.getByText("Looking for office-pc…")).toBeVisible();
  await phone.page.waitForTimeout(2000); // the computer is asked again meanwhile
  await expect(chooseFiles(phone)).toHaveCount(0);
  expect(introductions).toBe(0);

  await phone.page.unroute("**/api/state");
  await expect(phone.page.getByRole("radio", { name: "Through a computer" })).toBeChecked();
  await expect(chooseFiles(phone)).toBeEnabled();
});

test("after a reload a choice that can't be found again never becomes the computer", async ({
  pc,
  phone,
  server,
  newDevice,
}) => {
  const nobody = async (before: string) => {
    await phone.page.reload();
    await expect(
      phone.page.getByText(`First choose who gets the files. It was ${before}`),
    ).toBeVisible();
    await expect(phone.page.getByRole("radio", { checked: true })).toHaveCount(0);
    await expect(chooseFiles(phone)).toBeDisabled();
  };
  const guest = await newDevice("phone", "Guest");
  await guest.pair(server.address, PIN);
  await phone.sendTo("Guest");
  const row = (await pc.openSettings()).getByRole("listitem", { name: "Guest" });
  await row.getByRole("button", { name: "Forget" }).click();
  await row.getByRole("button", { name: "Forget it?" }).click();
  await expect(phone.page.getByText("Guest was removed from the list.")).toBeVisible();
  await nobody("Guest");

  await phone.sendTo(COMPUTER);
  await expect(chooseFiles(phone)).toBeEnabled();
});

type Introduction =
  | { type: "welcome"; id: string }
  | { type: "peers"; peers: { id: string; device: string | null }[] };

function onIntroduction(page: Page, heard: (message: Introduction) => void) {
  page.on("websocket", (socket) =>
    socket.on("framereceived", ({ payload }) => heard(JSON.parse(String(payload)))),
  );
}

test("a device is one choice with several tabs, and has the number it shows itself", async ({
  pc,
  phone,
  server,
  newDevice,
  scratch,
}) => {
  const marias = [await newDevice("phone", "Maria"), await newDevice("phone", "Maria")];
  for (const maria of marias) await maria.pair(server.address, PIN);
  const tab = await phone.page.context().newPage();
  const tabId = new Promise<string>((resolve) => {
    onIntroduction(tab, (message) => {
      if (message.type === "welcome") resolve(message.id);
    });
  });
  // The computer's page is open before the tab, and follows to it once it has heard of it.
  const follows = new Promise<void>((resolve) => {
    let heard = false;
    onIntroduction(pc.page, async (message) => {
      if (message.type !== "peers") return;
      const id = await tabId;
      const { device } = message.peers.find((peer) => peer.id === id) ?? {};
      heard ||= !!device && message.peers.find((peer) => peer.device === device)?.id === id;
    });
    const answered = async (request: Request) => {
      if (!heard || !request.url().endsWith("/api/state")) return;
      pc.page.off("request", answered);
      await request.response();
      resolve();
    };
    pc.page.on("request", answered);
  });
  await pc.page.reload();
  await expect.poll(() => pc.page.locator(".target-name").count()).toBe(4);
  await tab.goto(server.address);
  await expect(tab.getByRole("heading", { name: "Send to" })).toBeVisible();
  await follows;

  const names = (page: typeof tab) => page.locator(".target-name").allTextContents();
  for (const page of [pc.page, phone.page]) {
    await expect.poll(() => names(page)).toHaveLength(4);
  }
  const [, ...numbered] = (await names(phone.page)).filter((name) => name !== "Everyone");
  expect(numbered).toHaveLength(2);
  expect(await names(pc.page)).toEqual([phone.name, ...numbered, "Everyone"]);
  for (const maria of marias) {
    const own = maria.page.locator(".own-name strong");
    await expect.poll(async () => numbered.includes((await own.textContent()) ?? "")).toBe(true);
  }

  // Files come to the tab in use, and both ways are there although the name is not the only one.
  await pc.sendTo(phone.name, "Directly");
  await pc.chooseFiles(await makeFile(scratch, "note.txt", 12));
  await expect(tab.getByRole("listitem", { name: "note.txt" })).toBeVisible();
  await expect(phone.transfer("note.txt")).toHaveCount(0);
});

test("devices that are away take one row, and the chosen one stays on the screen", async ({
  phone,
  otherPhone,
  server,
  newDevice,
}) => {
  test.slow();
  const { page } = phone;
  const away: Device[] = [];
  for (const name of ["Cem", "Dora", "Emil"]) {
    const device = await newDevice("phone", name);
    await device.pair(server.address, PIN);
    away.push(device);
  }
  const radio = (name: string) => page.getByRole("radio", { name });
  await radio("Dora").check();
  for (const device of away) await device.leave();
  // The computer counts a device as away after ten seconds.
  const fold = page.getByRole("button", { name: "Not here right now (2)" });
  await expect(fold).toBeVisible({ timeout: 30_000 });
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(radio("Dora")).toBeChecked();
  await expect(radio(otherPhone.name)).toBeVisible();
  await expect(radio("Cem")).toHaveCount(0);

  await fold.focus();
  await page.keyboard.press("Enter");
  await expect(fold).toHaveAttribute("aria-expanded", "true");
  await radio("Emil").focus();
  await page.keyboard.press("Space");
  // It keeps its place under the finger, and the keyboard stays on it.
  await expect(radio("Emil")).toBeChecked();
  await expect(radio("Emil")).toBeFocused();
  await expect(chooseFiles(phone)).toHaveAccessibleDescription("To Emil");
  // Also when it moves up because it is back.
  await away[2]?.page.goBack();
  await expect(page.getByRole("button", { name: "Not here right now (2)" })).toBeVisible();
  await expect(radio("Emil")).toBeChecked();
  await expect(radio("Emil")).toBeFocused();
  await away[2]?.leave();
  await page.getByRole("button", { name: /Not here right now/ }).click();
  await expect(radio("Emil")).toBeChecked();
  await expect(radio("Dora")).toHaveCount(0);
  await expect(fold).toBeVisible();

  await away[0]?.page.goBack();
  await expect(radio("Cem")).toBeVisible();
});
