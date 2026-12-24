import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { contentsOf, MIB, makeFile } from "../support/files";
import type { AndroidPhone } from "./phone";
import { wait } from "./phone";
import { expect, test } from "./test";

const PATH = "/sdcard/Download";
const indexed = async (phone: AndroidPhone, name: string) => {
  const row = await phone.shell(
    `content query --uri content://media/external/file --projection _size --where "_display_name='${name}'"`,
  );
  return Number(/_size=(\d+)/.exec(row)?.[1] ?? -1);
};
const real = async (phone: AndroidPhone, name: string) =>
  Number(await phone.shell(`stat -c %s ${PATH}/${name}`).catch(() => "-1"));

test("what the index says during and after a push", async ({ bare, scratch }) => {
  test.setTimeout(400_000);
  const film = await makeFile(scratch, "film.mp4", 80 * MIB);
  for (let i = 0; i < 20; i++) {
    const name = `film${i}.mp4`;
    const seen: string[] = [];
    let done = 0;
    const pushing = bare.adb("push", film, `${PATH}/${name}`).then(() => {
      done = Date.now();
    });
    const until = Date.now() + 6000;
    while (Date.now() < until) {
      const size = await indexed(bare, name);
      const at = done ? `+${Date.now() - done}` : "during";
      const text = `${(size / MIB).toFixed(2)}`;
      if (seen.at(-1)?.split("=")[1] !== text) seen.push(`${at}=${text}`);
    }
    await pushing;
    console.log(`@@ ${i}: real ${(await real(bare, name)) / MIB} | index ${seen.join("  ")}`);
    await bare.shell(`rm ${PATH}/${name}`);
  }
});

test("a file that the index calls too short", async ({ android, saveDir, scratch }) => {
  test.setTimeout(240_000);
  const film = await makeFile(scratch, "film.mp4", 80 * MIB);
  const part = join(scratch, "part");
  await makeFile(scratch, "part", 1);
  const whole = await readFile(film);
  await (await import("node:fs/promises")).writeFile(part, whole.subarray(0, 50 * MIB));
  await android.adb("push", part, `${PATH}/film.mp4`);
  await wait(4000);
  console.log(`@@ short one: real ${(await real(android, "film.mp4")) / MIB}, index ${(await indexed(android, "film.mp4")) / MIB}`);
  // Below the layer that would tell the index.
  console.log("@@ root:", await android.adb("root").catch((error) => String(error)));
  await wait(3000);
  await android.adb("wait-for-device");
  await android.adb("push", film, "/data/local/tmp/film.mp4");
  await android.shell("dd if=/data/local/tmp/film.mp4 of=/data/media/0/Download/film.mp4 bs=1M conv=notrunc");
  console.log(`@@ grown: real ${(await real(android, "film.mp4")) / MIB}, index ${(await indexed(android, "film.mp4")) / MIB}`);
  const page = await (android as never as { connect(): Promise<import("@playwright/test").Page> }).connect().catch(() => null);
  if (page) {
    const { Device } = await import("../support/device");
    (android as never as { current: unknown }).current = new Device(page, "Anna’s phone");
  }
  await android.chooseFiles(["film.mp4"]);
  const card = android.device.transfer("film.mp4");
  await expect(card).toContainText("Saved on", { timeout: 120_000 });
  console.log(`@@ the page says: ${(await card.innerText()).replace(/\n+/g, " | ")}`);
  const saved = join(saveDir, "film.mp4");
  const { size } = await stat(saved);
  const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  console.log(`@@ saved ${size / MIB} MiB; the same as the beginning of the file: ${hash(await readFile(saved)) === hash(whole.subarray(0, size))}`);
  console.log(`@@ saved is the whole file: ${Object.keys(await contentsOf(saveDir)).length} file(s), ${size === whole.length}`);
});
