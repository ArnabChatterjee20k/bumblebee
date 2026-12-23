import { makeFile } from "../support/files";
import { COMPUTER, expect, PIN, test } from "../support/test";
test.use({ connectionLossExpected: true });
test("tmp many tabs", async ({ pc, phone, server, newDevice, scratch }) => {
  test.setTimeout(100_000);
  for (let i = 0; i < 17; i++) {
    const tab = await phone.page.context().newPage();
    await tab.goto(server.address);
    await expect(tab.getByRole("heading", { name: "Send to" })).toBeVisible();
  }
  const guest = await newDevice("phone", "Guest");
  await guest.pair(server.address, PIN);
  await pc.page.getByRole("radio", { name: "Guest" }).check();
  await expect(pc.page.getByRole("radio", { name: "Directly" })).toBeVisible();
  const last = phone.page.context().pages().at(-1);
  if (!last) throw new Error();
  await phone.page.close();
  await last.bringToFront();
  const chooser = last.waitForEvent("filechooser");
  await last.getByRole("button", { name: /choose files/i }).click();
  await (await chooser).setFiles(await makeFile(scratch, "n.txt", 12));
  await expect(last.getByRole("listitem", { name: "n.txt" })).toContainText(`Saved on ${COMPUTER}`);
});
