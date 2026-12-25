import type { Page } from "@playwright/test";
import { makeFile } from "../support/files";
import { COMPUTER, expect, test } from "../support/test";

/** Everything one can operate says what it is, also to a screen reader. */
async function everythingHasAName(page: Page): Promise<void> {
  for (const role of ["button", "link", "textbox", "radio", "progressbar", "dialog"] as const) {
    for (const element of await page.getByRole(role).all()) {
      await expect(element).toHaveAccessibleName(/\S/);
    }
  }
}

test("every control has a name, on every screen", async ({
  server,
  pc,
  phone,
  otherPhone,
  newDevice,
  scratch,
}) => {
  const visitor = await newDevice("phone", "Zoya’s phone");
  await visitor.page.goto(server.address);
  await expect(visitor.page.getByLabel("PIN")).toBeVisible();
  await everythingHasAName(visitor.page);
  await expect(visitor.page.locator("html")).toHaveAttribute("lang", "en");

  const photo = await makeFile(scratch, "photo.jpg", 1000);
  await phone.chooseFiles(photo);
  phone.sendTo(otherPhone.name, "Directly");
  await phone.chooseFiles(photo);
  await expect(otherPhone.page.getByRole("button", { name: "Accept" })).toBeVisible();
  // Reads out what happens, without having to look for it.
  await expect(phone.page.getByRole("status").first()).toContainText("photo.jpg");
  await everythingHasAName(otherPhone.page);
  // Receive would show it as long as it waits.
  await otherPhone.page.getByRole("button", { name: "Decline" }).click();
  for (const { page } of [pc, phone, otherPhone]) {
    await everythingHasAName(page);
    for (const dialog of ["Receive", "Settings"]) {
      await page.getByRole("button", { name: dialog }).click();
      await expect(page.getByRole("dialog", { name: dialog })).toBeVisible();
      await everythingHasAName(page);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      // Back where one was.
      await expect(page.getByRole("button", { name: dialog })).toBeFocused();
    }
  }
});

test("files can be sent with the keyboard alone", async ({ pc, phone, scratch }) => {
  const photo = await makeFile(scratch, "photo.jpg", 1000);
  const { page } = pc;
  await phone.isReady();
  // The computer's page has heard of the phone then.
  for (let i = 0; i < 2; i++) await page.waitForResponse(/\/api\/state$/);
  const press = async (button: string) => {
    await expect(async () => {
      await page.keyboard.press("Tab");
      await expect(page.getByRole("button", { name: button })).toBeFocused({ timeout: 1 });
    }).toPass({ intervals: [0] });
    await page.keyboard.press("Enter");
  };
  const choosing = page.waitForEvent("filechooser");
  await press("Choose files");
  await (await choosing).setFiles(photo);
  // Reads out where one is now.
  await expect(page.getByRole("heading", { name: "Who gets it?" })).toBeVisible();
  await expect(page.getByRole("button", { name: phone.name })).toBeVisible();
  await press("Everyone");
  await expect(pc.transfer("photo.jpg")).toContainText(
    "Every device can download it, also ones that connect later, until you remove it.",
  );
  await expect(phone.transfer("photo.jpg")).toContainText(`Browser on ${COMPUTER} sent you`);
});

test("everything fits with text twice as large", async ({ phone, otherPhone, scratch }) => {
  phone.sendTo(otherPhone.name, "Directly");
  await phone.chooseFiles(await makeFile(scratch, "photo.jpg", 1000));
  const { page } = otherPhone;
  await expect(page.getByRole("button", { name: "Accept" })).toBeVisible();
  // Whatever is wider than the screen is reported by the checks on every page.
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "200%";
  });
  await page.getByRole("button", { name: "Decline" }).click();
  for (const dialog of ["Receive", "Settings", "Change computer"]) {
    const button = page.getByRole("button", { name: dialog });
    await button.scrollIntoViewIfNeeded();
    const box = await button.boundingBox();
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(360);
    await button.click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
  const dialog = await otherPhone.askWho(await makeFile(scratch, "reply.txt", 10));
  await dialog.getByRole("radio", { name: "Directly" }).check();
  await dialog.getByRole("button", { name: "Another device" }).click();
  await expect(dialog.getByRole("img", { name: "QR code" })).toBeVisible();
});

test("a small phone shows Send and Receive without scrolling", async ({ phone }) => {
  const { page } = phone;
  await page.setViewportSize({ width: 320, height: 568 });
  for (const name of ["Choose files", "Choose folder", "Receive", "Settings"]) {
    await expect(page.getByRole("button", { name })).toBeInViewport({ ratio: 1 });
  }
});
