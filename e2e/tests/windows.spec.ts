import { expect, test } from "../support/test";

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
