import { appendFileSync } from "node:fs";
import { cpus } from "node:os";
import { bareSpeed } from "../support/bare-link";
import { hashFile, makeFile } from "../support/files";
import { COMPUTER, expect, test } from "../support/wifi-test";

/** About as long at every speed. */
const SECONDS = 8;
const FILM = "film.mp4";

// A busy computer needs several times as long.
test.slow();

for (const megabits of [100, 400]) {
  test.describe(() => {
    test.use({ megabits });

    // For information: computers are too uneven to fail a change on the numbers.
    test(`speed at ${megabits} Mbit/s`, async ({ wifi, pc, phone, otherPhone, scratch }) => {
      const size = (megabits / 8) * 1e6 * SECONDS;
      const film = await makeFile(scratch, FILM, size);
      const hash = await hashFile(film);
      const [computer, one, other] = [
        wifi.device(COMPUTER, "computer"),
        wifi.device(phone.name, "phone"),
        wifi.device(otherPhone.name, "phone"),
      ];
      let path = "";
      const speeds: [string, number][] = [];
      const measure = async (what: string, transfer: () => Promise<unknown>) => {
        const start = performance.now();
        await transfer();
        speeds.push([what, size / ((performance.now() - start) / 1000)]);
      };

      speeds.push(["bare link, phone to computer", await bareSpeed(one, computer, size)]);
      speeds.push(["bare link, phone to phone", await bareSpeed(one, other, size)]);

      phone.sendTo(COMPUTER);
      const before = await phone.page.locator(".card").count();
      const upload = await phone.openChooser();
      await measure("phone to computer, through the computer", async () => {
        await upload.setFiles(film);
        await phone.finishChoosing(before);
        await expect(phone.transfer(FILM)).toContainText(`Saved on ${COMPUTER}`, {
          timeout: 60_000,
        });
      });

      pc.sendTo(phone.name, "Through a computer");
      await pc.chooseFiles(film);
      const link = phone.transfer(FILM).getByRole("link", { name: "Download", exact: true });
      await expect(link).toBeVisible();
      await measure("computer to phone, through the computer", async () => {
        ({ path } = await phone.download(link));
      });
      expect(await hashFile(path)).toBe(hash);

      phone.sendTo(otherPhone.name, "Directly");
      await phone.chooseFiles(film);
      await expect(otherPhone.transfer(FILM)).toContainText("wants to send you");
      await measure("phone to phone, directly", async () => {
        ({ path } = await otherPhone.accept(FILM, 90_000));
      });
      expect(await hashFile(path)).toBe(hash);

      report(megabits, size, speeds);
      for (const [what, speed] of speeds) expect(speed, what).toBeGreaterThan(0);
    });
  });
}

function report(megabits: number, size: number, speeds: [string, number][]): void {
  const bare = speeds[0]?.[1] ?? Number.NaN;
  const table = [
    `### Link of ${megabits} Mbit/s, ${size / 1e6} MB, ${cpus().length} processors`,
    "",
    "| | MB/s | of the bare link |",
    "| --- | ---: | ---: |",
    ...speeds.map(
      ([what, speed]) =>
        `| ${what} | ${(speed / 1e6).toFixed(1)} | ${Math.round((speed / bare) * 100)}% |`,
    ),
    "",
  ].join("\n");
  console.log(`\n${table}`);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`);
}
