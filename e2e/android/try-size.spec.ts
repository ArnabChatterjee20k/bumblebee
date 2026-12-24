import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { MIB, makeFile } from "../support/files";
import type { AndroidPhone } from "./phone";
import { wait } from "./phone";
import { expect, test } from "./test";

const PATH = "/sdcard/Download";
const quiet = (work: Promise<string>) => work.catch((error) => `failed: ${String(error).slice(0, 200)}`);
/** Raw, so that a query that doesn't work can't look like an answer. */
const index = (phone: AndroidPhone, name: string) =>
  quiet(
    phone.shell(
      `content query --uri content://media/external/file --projection _display_name:_size:is_pending --where "_data LIKE '%/${name}'" 2>&1 | head -3`,
    ),
  );
const real = (phone: AndroidPhone, name: string) => quiet(phone.shell(`stat -c %s ${PATH}/${name}`));
const scan = (phone: AndroidPhone, name: string) =>
  quiet(
    phone.shell(
      `content call --uri content://media --method scan_file --arg /storage/emulated/0/Download/${name} 2>&1 | head -3`,
    ),
  );
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

test("index after a push", async ({ bare, scratch }) => {
  test.setTimeout(300_000);
  const film = await makeFile(scratch, "film.mp4", 80 * MIB);
  for (let i = 0; i < 25; i++) {
    const name = `film${i}.mp4`;
    await bare.adb("push", film, `${PATH}/${name}`);
    const first = await index(bare, name);
    await wait(2000);
    console.log(`@@ ${i}: real ${await real(bare, name)} | at once ${first} | later ${await index(bare, name)}`);
    await bare.shell(`rm ${PATH}/${name}`);
  }
});

for (const when of ["scanned while written, chosen afterwards", "chosen while written"]) {
  test(when, async ({ android, saveDir, scratch }) => {
    test.setTimeout(240_000);
    const film = await makeFile(scratch, "film.mp4", 80 * MIB);
    const whole = await readFile(film);
    await android.adb("push", film, "/data/local/tmp/film.mp4");
    const during = when.startsWith("chosen");
    const from = "/data/local/tmp/film.mp4";
    const writing = quiet(
      android.shell(
        `{ dd if=${from} bs=1M count=50; sleep ${during ? 75 : 12}; dd if=${from} bs=1M skip=50; } > ${PATH}/film.mp4 2>/dev/null; echo written`,
      ),
    );
    await wait(3000);
    console.log(`@@ half: real ${await real(android, "film.mp4")}, ${await index(android, "film.mp4")}`);
    console.log(`@@ scan: ${await scan(android, "film.mp4")} -> ${await index(android, "film.mp4")}`);
    if (!during) {
      console.log(`@@ ${await writing}`);
      await wait(3000);
      console.log(`@@ done: real ${await real(android, "film.mp4")}, ${await index(android, "film.mp4")}`);
    }
    await android.chooseFiles(["film.mp4"]);
    const card = android.device.transfer("film.mp4");
    await expect(card).toContainText("Saved on", { timeout: 60_000 }).catch(() => {});
    console.log(`@@ ${during ? `real now ${await real(android, "film.mp4")}, ` : ""}page: ${(await card.innerText()).replace(/\n+/g, " | ")}`);
    const saved = await readFile(join(saveDir, "film.mp4")).catch(() => null);
    if (saved) console.log(`@@ saved ${saved.length} of ${whole.length}; beginning of the original: ${sha(saved) === sha(whole.subarray(0, saved.length))}`);
    else console.log("@@ nothing saved");
    await writing;
  });
}
