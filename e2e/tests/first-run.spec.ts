import { join } from "node:path";
import { makeFile } from "../support/files";
import { expect, PIN, test } from "../support/test";

for (const how of ["the link", "the PIN"]) {
  test(`a phone that joins with ${how} gets the files that wait for it`, async ({
    pc,
    server,
    newDevice,
    scratch,
  }) => {
    // Nobody is there yet, so the code shows at once.
    await (await pc.openChooser()).setFiles(await makeFile(scratch, "song.mp3", 1000));
    const dialog = pc.page.getByRole("dialog", { name: "Send" });
    await expect(dialog.getByRole("img", { name: "QR code" })).toBeVisible();
    const phone = await newDevice("phone", "Anna’s phone");
    if (how === "the PIN") {
      await phone.pair(server.address, PIN);
    } else {
      await phone.page.goto(server.joinLink);
      await phone.isReady();
    }
    await expect(phone.page.getByText("sent you song.mp3").first()).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(pc.transfer("song.mp3")).toHaveCount(1);
  });
}

test("without a PIN, files go to nobody who just opens the page", async ({
  start,
  scratch,
  newDevice,
}) => {
  const args = ["--dir", join(scratch, "open"), "--port", "0", "--no-pin", "--no-qr"];
  const { address } = await start("serve", ...args, "--no-discovery");
  const phone = await newDevice("phone", "Anna’s phone");
  await phone.page.goto(address);
  await phone.isReady();
  const dialog = await phone.askWho(await makeFile(scratch, "song.mp3", 1000));
  await dialog.getByRole("button", { name: "Another device" }).click();
  await expect(dialog.getByRole("img", { name: "QR code" })).toBeVisible();
  const other = await newDevice("phone", "Someone");
  await other.page.goto(address);
  await expect(dialog.getByText("is connected now. Tap it to send.")).toBeVisible();
  await expect(phone.transfer("song.mp3")).toHaveCount(0);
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
