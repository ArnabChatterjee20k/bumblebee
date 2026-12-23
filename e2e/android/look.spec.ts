import { mkdir } from "node:fs/promises";
import { networkAddress } from "../support/bumblebee";
import { PIN, test } from "../support/test";
import { AndroidPhone } from "./phone";

test("look", async ({ server }, info) => {
  const phone = new AndroidPhone();
  const out = info.outputPath();
  await mkdir(out, { recursive: true });
  const shot = async (name: string) => {
    await phone.screenshot(out, name);
    await phone.describeScreen(name);
  };
  for (const kind of [
    "window_animation_scale",
    "transition_animation_scale",
    "animator_duration_scale",
  ])
    await phone.shell(`settings put global ${kind} 0`);
  await phone.shell(
    "mkdir -p '/sdcard/Pictures/Goa trip/day 1' && echo hi > '/sdcard/Pictures/Goa trip/a.txt' && echo ho > '/sdcard/Pictures/Goa trip/day 1/b.txt' && echo x > /sdcard/Download/one.txt && echo y > /sdcard/Download/two.txt",
  );
  try {
    const device = await phone.openChrome("Anna’s phone");
    await shot("0-chrome");
    console.log("address", networkAddress());
    await device.pair(server.address, PIN);
    console.log(
      await device.page.evaluate(() =>
        JSON.stringify({
          ua: navigator.userAgent,
          secure: isSecureContext,
          width: innerWidth,
          height: innerHeight,
          folderPicker: "showDirectoryPicker" in window,
          wakeLock: "wakeLock" in navigator,
          storage: "storage" in navigator,
          sw: "serviceWorker" in navigator,
          subtle: "subtle" in crypto && !!crypto.subtle,
          uuid: "randomUUID" in crypto,
          clipboard: "clipboard" in navigator,
          webkitdirectory: "webkitdirectory" in HTMLInputElement.prototype,
          rtc: typeof RTCPeerConnection,
          indexedDB: typeof indexedDB,
          share: "share" in navigator,
        }),
      ),
    );
    await shot("1-page");
    await device.page.getByRole("button", { name: "Choose files", exact: true }).click();
    await new Promise((r) => setTimeout(r, 4000));
    await shot("2-files");
    await phone.shell("input keyevent KEYCODE_BACK");
    await new Promise((r) => setTimeout(r, 2000));
    await shot("3-back");
    await device.page.getByRole("button", { name: "Choose folder", exact: true }).click();
    await new Promise((r) => setTimeout(r, 4000));
    await shot("4-folder");
  } finally {
    await shot("9-end");
    await phone.disconnect();
  }
});
