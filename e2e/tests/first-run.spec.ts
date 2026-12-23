import type { Page } from "@playwright/test";
import { COMPUTER, expect, PIN, test } from "../support/test";

/** Every way that was chosen on the page, even for a moment, since this was called. */
async function watchWays(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const ways: string[] = [];
    const look = () => {
      const way = document.querySelector(".route:has(:checked) .route-name")?.textContent;
      if (way && ways.at(-1) !== way) ways.push(way);
    };
    new MutationObserver(look).observe(document, { subtree: true, childList: true });
    document.addEventListener("change", look);
    Object.assign(window, { ways });
  });
  return () => page.evaluate(() => (window as unknown as { ways: string[] }).ways);
}

for (const how of ["the link", "the PIN"]) {
  test(`a phone that joins with ${how} gets files through the computer`, async ({
    pc,
    server,
    newDevice,
  }) => {
    const ways = await watchWays(pc.page);
    const phone = await newDevice("phone", "Anna’s phone");
    const row = pc.page.locator(".target").filter({ hasNotText: "Everyone" });
    // As fast as anyone can tap.
    const tapping = row.click();
    if (how === "the PIN") {
      await phone.pair(server.address, PIN);
    } else {
      await phone.page.goto(server.joinLink);
      await phone.isReady();
    }
    await tapping;
    await expect(pc.page.getByRole("radio", { name: "Through a computer" })).toBeChecked();
    await pc.page.waitForResponse(/\/api\/state$/);
    await pc.page.waitForResponse(/\/api\/state$/);
    expect(await ways()).toEqual(["Through a computer"]);
    await expect(pc.page.getByRole("button", { name: "Choose files" })).toBeEnabled();
  });
}

test("nobody is chosen when a phone joins", async ({ pc, phone }) => {
  await expect(pc.page.getByRole("radio", { name: phone.name })).toBeVisible();
  await expect(pc.page.getByRole("radio", { checked: true })).toHaveCount(0);
  await expect(phone.page.getByRole("radio", { name: COMPUTER })).toBeChecked();
});

test("two new phones with the same made-up name get different ones", async ({
  server,
  newDevice,
}) => {
  const names: string[] = [];
  for (let i = 0; i < 3; i++) {
    const { page } = await newDevice("phone", "");
    await page.addInitScript(() => {
      if (!localStorage.getItem("bumblebee.name"))
        localStorage.setItem("bumblebee.name", "Android phone (Aster)");
    });
    await page.goto(server.joinLink);
    const own = page.getByText("Others see this device as").getByRole("strong");
    await expect(own).toBeVisible();
    if (i > 0) await expect(own).not.toContainText("Aster");
    names.push(await own.innerText());
  }
  expect(names[0]).toBe("Android phone (Aster)");
  expect(new Set(names).size).toBe(3);
});
