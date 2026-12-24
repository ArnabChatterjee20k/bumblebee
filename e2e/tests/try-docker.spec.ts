import { hashFile, makeFile } from "../support/files";
import { expect, test } from "../support/test";

test("the image introduces two devices that send both ways", async ({ newDevice, scratch }) => {
  const address = process.env.DOCKER_ADDRESS ?? "";
  const phone = await newDevice("phone", "Anna’s phone");
  const laptop = await newDevice("computer", "Ravi’s laptop");
  for (const device of [phone, laptop]) {
    await device.page.goto(address);
    await device.isReady();
    const settings = await device.openSettings();
    await settings.getByLabel("This device’s name").fill(device.name);
    await settings.getByRole("button", { name: "Save" }).click();
    await expect(settings.getByText("Saved", { exact: true })).toBeVisible();
    await device.closeDialog();
  }
  for (const [from, to, name] of [
    [phone, laptop, "photo.jpg"],
    [laptop, phone, "film.mp4"],
  ] as const) {
    const file = await makeFile(scratch, name, 20_000_000);
    await from.sendTo(to.name);
    await from.chooseFiles(file);
    const download = await to.accept(name);
    expect(await hashFile(download.path)).toBe(await hashFile(file));
    await expect(from.transfer(name)).toContainText(`Everything arrived at ${to.name}`);
    console.log(`@@ ${name} arrived unchanged from ${from.name} to ${to.name}`);
  }
});
