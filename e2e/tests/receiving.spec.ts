import type { Device } from "../support/device";
import { CHUNK, makeFile, makeFiles } from "../support/files";
import { expect, test } from "../support/test";

const forYou = ({ page }: Device) => page.getByRole("region", { name: "For you" });

test("what arrives is on the screen at once, with its button", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const { page } = otherPhone;
  await page.setViewportSize({ width: 360, height: 640 });
  phone.sendTo(otherPhone.name, "Through a computer");
  await phone.chooseFiles(await makeFile(scratch, "beach.mp4", 1000));
  await expect(forYou(otherPhone)).toContainText(`${phone.name} sent you beach.mp4`);
  const download = forYou(otherPhone).getByRole("link", { name: "Download", exact: true });
  await expect(download).toBeInViewport({ ratio: 1 });
  await expect(page).toHaveTitle(`(1) ${phone.name} sent you beach.mp4`);
  await expect(page.getByRole("status").first()).toHaveText(`${phone.name} sent you beach.mp4`);

  phone.sendTo(otherPhone.name, "Directly");
  await phone.chooseFiles(await makeFile(scratch, "sunset.mp4", 1000));
  const accept = forYou(otherPhone).getByRole("button", { name: "Accept" });
  await expect(accept).toBeInViewport({ ratio: 1 });
  await expect(page).toHaveTitle(`(2) ${phone.name} wants to send you sunset.mp4`);
});

test("a downloaded file moves down and says where it is, also after a reload", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const photos = await makeFiles(scratch, { "a.jpg": 1000, "b.jpg": 1000 });
  phone.sendTo(otherPhone.name, "Through a computer");
  await phone.chooseFiles(photos);
  const top = forYou(otherPhone);
  const keep =
    "If the browser asks about “a.jpg and 1 more.zip”, choose “Keep”, “Download” or “Download anyway”.";
  await expect(top).toContainText(keep);
  await otherPhone.download(top.getByRole("link", { name: "Download all (.zip)" }));
  await expect(top).toHaveCount(0);
  await phone.chooseFiles(await makeFile(scratch, "later.txt", 10));
  await top.getByRole("button", { name: "Not now" }).click();
  await expect(top).toHaveCount(0);

  await otherPhone.page.reload();
  const card = otherPhone.transfer("a.jpg and 1 more");
  await expect(card).toContainText(`${keep} Then look for it in this phone’s Downloads.`);
  await expect(card.getByRole("link", { name: "Download again" })).toBeVisible();
  await expect(otherPhone.transfer("later.txt")).toContainText("Ready to download");
  await expect(top).toHaveCount(0);
  await expect(otherPhone.page).toHaveTitle("bumblebee");
});

test("the list of files says what to choose when the browser asks about one", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  phone.sendTo(otherPhone.name, "Through a computer");
  const hint = (answer: string) =>
    `If the browser asks about one of these files, choose ${answer}.`;
  await phone.chooseFiles(await makeFiles(scratch, { "b.jpg": 10, "report.docx": 10 }));
  const top = forYou(otherPhone);
  await top.getByText("Show 2 files").click();
  await expect(top.getByText(hint("“Keep”, “Download” or “Download anyway”"))).toBeVisible();
  await top.getByRole("button", { name: "Not now" }).click();
  // Chrome only asks about pictures when the name is there already.
  await phone.chooseFiles(await makeFiles(scratch, { "c.jpg": 10, "d.jpg": 10 }));
  await top.getByText("Show 2 files").click();
  await expect(top.getByText("d.jpg")).toBeVisible();
  await expect(top.getByText(hint("“Download”"))).toBeVisible();
});

test("the page does not move under a finger, and a bar says what is there", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const { page } = otherPhone;
  const chooseFiles = page.getByRole("button", { name: "Choose files" });
  const before = await chooseFiles.boundingBox();
  await page.evaluate(() => {
    const touching = setInterval(() => document.body.dispatchEvent(new Event("pointerdown")), 100);
    Object.assign(window, { liftFinger: () => clearInterval(touching) });
  });
  phone.sendTo(otherPhone.name, "Through a computer");
  await phone.chooseFiles(await makeFile(scratch, "beach.mp4", 1000));
  const bar = page.getByRole("button", { name: `${phone.name} sent you beach.mp4 Show` });
  await expect(bar).toBeVisible();
  // Longer than the page waits after the last touch.
  await page.waitForTimeout(2000);
  await expect(forYou(otherPhone)).toHaveCount(0);
  expect(await chooseFiles.boundingBox()).toEqual(before);

  await page.evaluate(() => (window as unknown as { liftFinger: () => void }).liftFinger());
  await expect(forYou(otherPhone)).toBeVisible();
  await expect(bar).toHaveCount(0);

  await page.setViewportSize({ width: 360, height: 440 }); // as with the keyboard on the screen
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await bar.click();
  const download = forYou(otherPhone).getByRole("link", { name: "Download", exact: true });
  await expect(download).toBeInViewport({ ratio: 1 });
  await expect(bar).toHaveCount(0);
});

test("two tabs agree on what was downloaded or put off", async ({
  phone,
  otherPhone,
  server,
  scratch,
}) => {
  phone.sendTo(otherPhone.name, "Through a computer");
  for (const name of ["one.txt", "two.txt"])
    await phone.chooseFiles(await makeFile(scratch, name, 9));
  const tab = await otherPhone.page.context().newPage();
  await tab.goto(server.address);
  const inTab = tab.getByRole("region", { name: "For you" }).getByRole("listitem");
  await expect(inTab).toHaveCount(2);
  const first = forYou(otherPhone).getByRole("listitem", { name: "one.txt" });
  await otherPhone.download(first.getByRole("link", { name: "Download" }));
  await expect(inTab).toHaveCount(1);
  await inTab.getByRole("button", { name: "Not now" }).click();
  await expect(forYou(otherPhone)).toHaveCount(0);
  await otherPhone.page.reload();
  await expect(otherPhone.transfer("two.txt")).toBeVisible();
  await expect(forYou(otherPhone)).toHaveCount(0);
});

test("the keyboard stays where it was after Not now", async ({ phone, otherPhone, scratch }) => {
  phone.sendTo(otherPhone.name, "Through a computer");
  for (const name of ["one.txt", "two.txt"])
    await phone.chooseFiles(await makeFile(scratch, name, 9));
  await expect(forYou(otherPhone).getByRole("listitem")).toHaveCount(2);
  await forYou(otherPhone).getByRole("button", { name: "Not now" }).first().press("Enter");
  await expect(forYou(otherPhone)).toBeFocused();
  await forYou(otherPhone).getByRole("button", { name: "Not now" }).press("Enter");
  await expect(otherPhone.page.getByRole("region", { name: "Transfers" })).toBeFocused();
});

test("after Accept the progress and the end are where the button was", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const { page } = otherPhone;
  await page.setViewportSize({ width: 360, height: 640 });
  await phone.stallDirectAfter(CHUNK * 3.5);
  phone.sendTo(otherPhone.name, "Directly");
  await phone.chooseFiles(await makeFile(scratch, "beach.mp4", CHUNK * 6));
  const top = forYou(otherPhone);
  await top.getByRole("button", { name: "Accept" }).click();
  await expect(top.getByRole("progressbar")).toBeInViewport({ ratio: 1 });
  await expect(top.getByText("Keep both screens on")).toBeInViewport({ ratio: 1 });
  // It no longer waits for the person.
  await expect(page).toHaveTitle("bumblebee");
  await expect(otherPhone.transfer("beach.mp4")).toHaveCount(1);
  const downloading = page.waitForEvent("download", { timeout: 40_000 });
  await phone.letDirectGoOn();
  await downloading;
  await expect(top.getByText("in this phone’s Downloads")).toBeInViewport({ ratio: 1 });

  // Something new comes first, and this stays below it.
  await phone.chooseFiles(await makeFile(scratch, "sunset.mp4", 1000));
  await expect(top.getByRole("listitem")).toHaveCount(2);
  await expect(top.getByRole("listitem").first()).toContainText("wants to send you sunset.mp4");
  await top.getByRole("button", { name: "Decline" }).click();
  await expect(top.getByRole("listitem")).toHaveCount(1);
  await expect(top).toContainText("in this phone’s Downloads");
});

test("a click waits until the page takes taps again and does not scroll it", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const { page } = otherPhone;
  await page.setViewportSize({ width: 360, height: 640 });
  phone.sendTo(otherPhone.name, "Directly");
  await phone.chooseFiles(await makeFile(scratch, "beach.mp4", 1000));
  const accept = forYou(otherPhone).getByRole("button", { name: "Accept", exact: true });
  await expect(accept).toBeVisible();
  await expect(page.locator(".settling")).toHaveCount(0);
  // As long as Playwright needs to scroll the button to the top of the screen.
  await page.evaluate(() => {
    const main = document.querySelector("main");
    main?.classList.add("settling");
    setTimeout(() => main?.classList.remove("settling"), 400);
    addEventListener("scroll", () => document.body.setAttribute("data-scrolled", ""));
  });
  await accept.click();
  await expect(forYou(otherPhone)).toContainText("in this phone’s Downloads");
  await expect(page.locator("[data-scrolled]")).toHaveCount(0);
});

test("a double tap on Accept does not pause", async ({ phone, otherPhone, scratch }) => {
  await phone.stallDirectAfter(CHUNK);
  phone.sendTo(otherPhone.name, "Directly");
  await phone.chooseFiles(await makeFile(scratch, "film.mp4", 3 * CHUNK));
  const card = forYou(otherPhone);
  await otherPhone.doubleTap(card.getByRole("button", { name: "Accept", exact: true }));
  await expect(card.getByRole("progressbar")).toBeVisible();
  // The other phone would hear of it.
  await otherPhone.page.waitForTimeout(1000);
  for (const device of [phone, otherPhone]) {
    await expect(device.transfer("film.mp4")).not.toContainText("Paused");
  }
  await phone.letDirectGoOn();
  await expect(card).toContainText("in this phone’s Downloads");
});

test("a received file stays where it was while an older one still waits", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  await otherPhone.page.setViewportSize({ width: 360, height: 640 });
  phone.sendTo(otherPhone.name, "Through a computer");
  await phone.chooseFiles(await makeFile(scratch, "old.txt", 10));
  await expect(forYou(otherPhone)).toContainText("old.txt");
  phone.sendTo(otherPhone.name, "Directly");
  await phone.chooseFiles(await makeFile(scratch, "beach.mp4", 1000));
  await otherPhone.accept("beach.mp4");
  const place = forYou(otherPhone).getByText("in this phone’s Downloads");
  await expect(place).toBeInViewport({ ratio: 1 });
  await otherPhone.page.waitForTimeout(1000);
  await expect(place).toBeInViewport({ ratio: 1 });
});

test("the first of three files stays where it was when it is accepted", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  await otherPhone.page.setViewportSize({ width: 360, height: 640 });
  await phone.stallDirectAfter(CHUNK);
  phone.sendTo(otherPhone.name, "Directly");
  const top = forYou(otherPhone);
  for (const name of ["a.bin", "b.bin", "c.bin"]) {
    await phone.chooseFiles(await makeFile(scratch, name, CHUNK * 2));
    await expect(top.getByRole("listitem", { name })).toBeVisible();
  }
  const first = top.getByRole("listitem").first();
  await expect(first).toContainText("c.bin");
  await first.getByRole("button", { name: "Accept" }).click();
  await expect(top.getByRole("progressbar")).toBeInViewport({ ratio: 1 });
  await expect(first).toContainText("c.bin");
  await expect(first.getByText("Keep both screens on")).toBeInViewport({ ratio: 1 });
});

test("a finished file does not move the page under a finger when a new one arrives", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const { page } = otherPhone;
  phone.sendTo(otherPhone.name, "Directly");
  await phone.chooseFiles(await makeFile(scratch, "one.txt", 10));
  await otherPhone.accept("one.txt");
  await expect(forYou(otherPhone)).toContainText("in this phone’s Downloads");
  const before = await page.getByRole("button", { name: "Choose files" }).boundingBox();
  await page.evaluate(() => {
    setInterval(() => document.body.dispatchEvent(new Event("pointerdown")), 100);
  });
  await phone.chooseFiles(await makeFile(scratch, "two.txt", 10));
  await expect(page.getByRole("button", { name: /two\.txt Show$/ })).toBeVisible();
  await page.waitForTimeout(700);
  expect(await page.getByRole("button", { name: "Choose files" }).boundingBox()).toEqual(before);
});

test("files that are arriving never hide one that waits for an answer", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  const { page } = otherPhone;
  await page.setViewportSize({ width: 360, height: 640 });
  await phone.stallDirectAfter(CHUNK);
  phone.sendTo(otherPhone.name, "Directly");
  const top = forYou(otherPhone);
  for (const name of ["old", "a", "b", "c"]) {
    await phone.chooseFiles(await makeFile(scratch, `${name}.bin`, CHUNK * 2));
    await expect(top.getByRole("listitem", { name: `${name}.bin` })).toBeVisible();
    if (name === "old") continue;
    const card = top.getByRole("listitem", { name: `${name}.bin` });
    await card.getByRole("button", { name: "Accept" }).click();
    await expect(card).not.toContainText("wants to send you");
  }
  const old = top.getByRole("listitem", { name: "old.bin" });
  await expect(old.getByRole("button", { name: "Accept" })).toBeInViewport({ ratio: 1 });
  // Only the one accepted last is still where it was.
  await expect(top.getByRole("listitem").nth(1)).toContainText("old.bin");
  await expect(top.getByRole("listitem")).toHaveCount(4);
});

test("what was received stays at the top until it is removed", async ({
  phone,
  otherPhone,
  scratch,
}) => {
  phone.sendTo(otherPhone.name, "Directly");
  await phone.chooseFiles(await makeFile(scratch, "beach.mp4", 1000));
  await otherPhone.accept("beach.mp4");
  const top = forYou(otherPhone);
  await expect(top).toContainText("in this phone’s Downloads");
  await top.getByRole("button", { name: "Remove from list" }).click();
  await expect(otherPhone.transfer("beach.mp4")).toHaveCount(0);
  await expect(top).toHaveCount(0);
});

test("Receive shows a file that waits already", async ({ phone, otherPhone, scratch }) => {
  const { page } = otherPhone;
  await page.setViewportSize({ width: 320, height: 568 });
  phone.sendTo(otherPhone.name, "Through a computer");
  await phone.chooseFiles(await makeFile(scratch, "beach.mp4", 1000));
  const top = forYou(otherPhone);
  await expect(top).toContainText("sent you beach.mp4");
  const receive = page.getByRole("button", { name: "Receive", exact: true });
  await receive.click();
  await expect(top).toBeFocused();
  await expect(top.getByRole("link", { name: "Download", exact: true })).toBeInViewport({
    ratio: 1,
  });
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await top.getByRole("button", { name: "Not now" }).click();
  await receive.click();
  await expect(page.getByRole("heading", { name: "Ready for files" })).toBeVisible();
});
