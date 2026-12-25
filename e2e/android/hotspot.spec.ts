import { spawn } from "node:child_process";
import { makeFile } from "../support/files";
import { expect, test } from "./test";

const PORT = "7899";
const SITE = `http://localhost:${PORT}/bumblebee/`;

test("a code has the address of a hotspot that was turned on while the page was open", async ({
  bare,
  newDevice,
  scratch,
}) => {
  const server = spawn("node", ["support/pages-server.mjs"], {
    env: { ...process.env, PORT },
    stdio: "ignore",
  });
  const { page } = bare.device;
  /** Opens the code of the laptop, and returns the one that the phone makes. */
  const answer = async (link: string): Promise<Buffer> => {
    await page.evaluate((hash) => {
      location.hash = hash;
    }, new URL(link).hash);
    await page.getByRole("dialog").getByRole("button", { name: "Receive" }).click();
    const code = await page.locator(".code-link").textContent({ timeout: 20_000 });
    return Buffer.from(code?.split("#c=")[1] ?? "", "base64url");
  };
  const hotspotAddress = async (): Promise<number[]> => {
    const line = await bare.shell("ip -4 -o addr show wlan0");
    return (/inet (\S+)\//.exec(line)?.[1] ?? "").split(".").map(Number);
  };
  try {
    // So that turning on the hotspot doesn't change the way to the internet, as with mobile data.
    await bare.shell("svc wifi disable");
    await expect.poll(hotspotAddress).toEqual([0]);
    // The page may only use a camera on a secure address, and this counts as one.
    await bare.adb("reverse", `tcp:${PORT}`, `tcp:${PORT}`);
    await bare.shell("pm grant com.android.chrome android.permission.CAMERA");
    await page.context().grantPermissions(["camera"], { origin: new URL(SITE).origin });
    const laptop = await newDevice("computer", "Ravi’s laptop");
    await expect(() => laptop.page.goto(SITE)).toPass();
    await (await laptop.openChooser()).setFiles(await makeFile(scratch, "photo.jpg", 1000));
    const link = (await laptop.page.locator(".code-link").textContent()) ?? "";

    await page.goto(SITE);
    const before = await answer(link);
    await bare.shell("su 0 cmd wifi start-softap bee-hotspot open");
    await expect.poll(hotspotAddress).toHaveLength(4);
    const address = Buffer.from(await hotspotAddress());
    expect(before.includes(address)).toBe(false);
    expect((await answer(link)).includes(address)).toBe(true);
  } finally {
    await bare.shell("su 0 cmd wifi stop-softap");
    await bare.shell("svc wifi enable");
    await bare.adb("reverse", "--remove-all");
    server.kill();
  }
});
