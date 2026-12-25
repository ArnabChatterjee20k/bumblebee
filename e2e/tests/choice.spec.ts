import type { Page, Request } from "@playwright/test";
import type { Device } from "../support/device";
import { contentsOf, hashFile, makeFile } from "../support/files";
import { COMPUTER, expect, PIN, test } from "../support/test";

test.use({ connectionLossExpected: true });

const chooseFiles = ({ page }: Device) => page.getByRole("button", { name: "Choose files" });

test("files for a device that left go to nobody until someone else is tapped", async ({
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

  const dialog = await cem.askWho(letter);
  const rows = dialog.getByRole("button", { name: "Bob", exact: true });
  await expect(rows).toBeEnabled();
  await bob.leave();
  await expect(rows).toBeDisabled();
  await expect(rows).toHaveAccessibleDescription("No longer connected");

  // Someone called Bob is there. Nothing shows that it is the same device, so it has its own row.
  await bob.page.goto(address);
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toBeDisabled();
  await rows.last().click();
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
  const dialog = await phone.askWho(letter);
  await dialog.getByRole("radio", { name: "Directly" }).check();
  const row = dialog.getByRole("button", { name: otherPhone.name });
  await expect(row).toBeEnabled();
  await otherPhone.leave();
  await expect(row).toBeDisabled();
  await expect(row).toHaveAccessibleDescription("Can’t be reached directly");

  await otherPhone.page.goto(server.address);
  await row.click();
  await otherPhone.accept("letter.txt");
  expect(uploads).toBe(0);
  expect(await contentsOf(saveDir)).toEqual({});

  // Unless the person says so.
  await otherPhone.leave();
  await phone.askWho(letter);
  await expect(row).toBeDisabled();
  await dialog.getByRole("radio", { name: "Through a computer" }).check();
  await row.click();
  await expect(
    phone.page.getByRole("listitem").filter({ hasText: "can download it now, or later" }),
  ).toBeVisible();
  expect(uploads).toBe(1);
});

test("the computer gets files without a question when nobody else is there", async ({
  phone,
  server,
  newDevice,
  scratch,
}) => {
  const button = chooseFiles(phone);
  await expect(button).toHaveAccessibleDescription(new RegExp(`^To ${COMPUTER}`));
  const before = await button.boundingBox();
  const chooser = await phone.openChooser();
  const guest = await newDevice("phone", "Guest");
  await guest.pair(server.address, PIN);
  // Nobody is named any more, but this choice began while the computer was. Nothing moved.
  await expect(button).toHaveAccessibleDescription("Then tap who gets it.");
  expect(await button.boundingBox()).toEqual(before);
  await chooser.setFiles(await makeFile(scratch, "letter.txt", 1000));
  await expect(phone.transfer("letter.txt")).toContainText(`Saved on ${COMPUTER}`);

  await phone.askWho(await makeFile(scratch, "photo.jpg", 1000));
  await expect(phone.transfer("photo.jpg")).toHaveCount(0);
});

test("dropped files go to whom the page names then, not when a file window was opened", async ({
  phone,
  server,
  newDevice,
  scratch,
}) => {
  await phone.openChooser(); // and closed again without files, of which the page hears nothing
  const guest = await newDevice("phone", "Guest");
  await guest.pair(server.address, PIN);
  await expect(chooseFiles(phone)).toHaveAccessibleDescription("Then tap who gets it.");
  await phone.dropOnly([await makeFile(scratch, "secret.txt", 1000)]);
  const dialog = phone.page.getByRole("dialog", { name: "Send" });
  await expect(dialog.getByRole("heading", { name: "Who gets it?" })).toBeVisible();
  await expect(phone.transfer("secret.txt")).toHaveCount(0);

  // Files dropped on the open list take the place of the others, and it still asks.
  await phone.dropOnly([await makeFile(scratch, "other.txt", 1000)]);
  await expect(dialog.getByText(/^other\.txt/)).toBeVisible();
  await dialog.getByRole("button", { name: COMPUTER, exact: true }).click();
  await expect(phone.transfer("other.txt")).toContainText(`Saved on ${COMPUTER}`);
  await expect(phone.transfer("secret.txt")).toHaveCount(0);
});

for (const [width, height, text] of [
  [390, 844, "100%"],
  [320, 568, "100%"],
  [320, 568, "200%"],
  [1280, 800, "100%"],
] as const) {
  test(`nothing in the open list moves when devices come and go, at ${width} × ${height} with text at ${text}`, async ({
    phone,
    server,
    newDevice,
    scratch,
  }) => {
    const { page } = phone;
    await page.setViewportSize({ width, height });
    await page.evaluate((size) => {
      document.documentElement.style.fontSize = size;
    }, text);
    const dialog = await phone.askWho(await makeFile(scratch, "private.txt", 1000));
    /** Where each thing that can be tapped is. A device keeps its row when it gets a number. */
    const places = () =>
      dialog.locator(".target, .fold, .route").evaluateAll((all) =>
        all.map((one) => {
          const { x, y, height } = one.getBoundingClientRect();
          const name = one.querySelector(".target-name, .route-name")?.textContent ?? "";
          return { name: name.replace(/ #\w{4}$/, ""), x, y, height };
        }),
      );
    const way = dialog.getByRole("radio", { name: "Directly" });
    const alone = await places();
    expect(alone.map(({ name }) => name)).toEqual([
      "Through a computer",
      "Directly",
      COMPUTER,
      "Another device",
    ]);
    if (text === "100%") {
      await expect(dialog.getByRole("button", { name: COMPUTER })).toBeInViewport({ ratio: 1 });
    }

    const name = "Guest with a long name";
    const guests = dialog.getByRole("button", { name: new RegExp(`^${name}`) });
    const guest = await newDevice("phone", name);
    await guest.pair(server.address, PIN);
    await expect(guests).toHaveCount(1);
    await expect(dialog.getByRole("button", { name: "Everyone" })).toBeAttached();
    const two = await places();
    expect(two.slice(0, alone.length)).toEqual(alone);

    // Now both have a number, which makes their names longer.
    const twin = await newDevice("phone", name);
    await twin.pair(server.address, PIN);
    await expect(guests).toHaveCount(2);
    await expect(guests.first()).toHaveAccessibleName(/#/);
    const three = await places();
    expect(three.slice(0, two.length)).toEqual(two);

    await way.check();
    await guest.leave();
    await expect(guests.first()).toBeDisabled();
    expect(await places()).toEqual(three);
  });
}

test("a device that was removed can't be tapped any more", async ({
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

  const dialog = await phone.askWho(await makeFile(scratch, "letter.txt", 1000));
  const guestRow = dialog.getByRole("button", { name: "Guest" });
  await expect(guestRow).toBeEnabled();
  const row = (await pc.openSettings()).getByRole("listitem", { name: "Guest" });
  await row.getByRole("button", { name: "Forget" }).click();
  await row.getByRole("button", { name: "Forget it?" }).click();
  await expect(guestRow).toBeDisabled();
  await dialog.getByRole("button", { name: COMPUTER, exact: true }).click();
  await expect(phone.transfer("letter.txt")).toContainText(`Saved on ${COMPUTER}`);
});

test("the way is still there after a reload, and the computer doesn't send to itself", async ({
  pc,
  phone,
  otherPhone,
  scratch,
}) => {
  const letter = await makeFile(scratch, "letter.txt", 1000);
  const dialog = await pc.askWho(letter);
  await expect(dialog.getByRole("button", { name: phone.name })).toBeVisible();
  await expect(dialog.getByRole("button", { name: COMPUTER })).toHaveCount(0);
  await expect(dialog.getByRole("radio", { name: "Through a computer" })).toBeChecked();
  await dialog.getByRole("radio", { name: "Directly" }).check();
  await dialog.getByRole("button", { name: otherPhone.name }).click();
  await expect(otherPhone.transfer("letter.txt")).toContainText("wants to send you");
  await otherPhone.transfer("letter.txt").getByRole("button", { name: "Decline" }).click();
  await pc.page.reload();
  await pc.askWho(letter);
  await expect(dialog.getByRole("radio", { name: "Directly" })).toBeChecked();
});

test("after a reload nothing can be sent until the computer has answered", async ({ phone }) => {
  await phone.page.route("**/api/state", (route) => route.abort());
  let introductions = 0;
  phone.page.on("websocket", () => introductions++);
  await phone.page.reload();
  await expect(phone.page.getByText("Looking for office-pc…")).toBeVisible();
  await phone.page.waitForTimeout(2000); // the computer is asked again meanwhile
  await expect(chooseFiles(phone)).toHaveCount(0);
  expect(introductions).toBe(0);

  await phone.page.unroute("**/api/state");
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
  await pc.isReady();
  await tab.goto(server.address);
  await expect(tab.getByRole("button", { name: "Choose files" })).toBeVisible();
  await follows;

  const note = await makeFile(scratch, "note.txt", 12);
  for (const device of [pc, phone]) await device.askWho(note);
  const names = async (page: typeof tab) =>
    (await page.locator(".target-name").allTextContents()).filter(
      (name) => name !== "Another device",
    );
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
  pc.sendTo(phone.name, "Directly");
  await pc.chooseRecipient();
  await expect(tab.getByRole("listitem", { name: "note.txt" })).toBeVisible();
  await expect(phone.transfer("note.txt")).toHaveCount(0);
});

test("devices that are away take one row", async ({
  phone,
  otherPhone,
  server,
  newDevice,
  scratch,
}) => {
  test.slow();
  const away: Device[] = [];
  for (const name of ["Cem", "Dora"]) {
    const device = await newDevice("phone", name);
    await device.pair(server.address, PIN);
    away.push(device);
  }
  for (const device of away) await device.leave();
  const letter = await makeFile(scratch, "letter.txt", 1000);
  // The computer counts a device as away after ten seconds.
  const dialog = phone.page.getByRole("dialog", { name: "Send" });
  const fold = dialog.getByRole("button", { name: "Not here right now (2)" });
  await expect(async () => {
    await phone.askWho(letter);
    const isThere = (await fold.count()) === 1;
    if (!isThere) await phone.closeDialog();
    expect(isThere).toBe(true);
  }).toPass({ timeout: 40_000 });
  const row = (name: string) => dialog.getByRole("button", { name, exact: true });
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(row(otherPhone.name)).toBeVisible();
  await expect(row("Cem")).toHaveCount(0);

  await fold.focus();
  await phone.page.keyboard.press("Enter");
  await expect(fold).toHaveAttribute("aria-expanded", "true");
  // It keeps its place when it is back, so that nothing moves under a finger.
  await away[0]?.page.goBack();
  await expect(row("Cem")).toHaveAccessibleDescription("Online");
  await expect(fold).toBeVisible();
  await row("Dora").click();
  await expect(phone.transfer("letter.txt")).toContainText("can download it now, or later");
});
