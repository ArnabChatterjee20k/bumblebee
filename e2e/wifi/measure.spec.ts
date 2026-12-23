import { appendFileSync } from "node:fs";
import { bareSpeed } from "../support/bare-link";
import { hashFile, makeFile } from "../support/files";
import { phoneIsFirefox, test } from "../support/wifi-test";

const VARIANT = process.env.VARIANT ?? "?";
test.describe.configure({ retries: 0 });

for (const megabits of [100, 400]) {
  for (const from of phoneIsFirefox ? ["Firefox", "Chrome"] : ["Chrome"]) {
    test.describe(() => {
      test.use({ megabits });
      test(`${from} at ${megabits}`, async ({ wifi, phone, otherPhone, scratch }) => {
        test.setTimeout(400_000);
        const to = phoneIsFirefox && from === "Firefox" ? "Chrome" : phoneIsFirefox ? "Firefox" : "Chrome";
        const [sender, receiver] = phoneIsFirefox && from === "Chrome" ? [otherPhone, phone] : [phone, otherPhone];
        const size = megabits * 1e6;
        const film = await makeFile(scratch, "film.mp4", size);
        const hash = await hashFile(film);
        const bare = await bareSpeed(wifi.device(sender.name, "phone"), wifi.device(receiver.name, "phone"), size);
        const speeds: string[] = [];
        for (let round = 0; round < 3; round++) {
          await sender.sendTo(receiver.name, "Directly");
          await sender.chooseFiles(film);
          const row = receiver.transfer("film.mp4").filter({ hasText: "wants to send you this" });
          await row.waitFor();
          const start = performance.now();
          let speed = "over 60 s";
          try {
            const downloading = receiver.page.waitForEvent("download", { timeout: 60_000 });
            await row.getByRole("button", { name: "Accept", exact: true }).click();
            const download = await downloading;
            speed = (size / 1e3 / (performance.now() - start)).toFixed(1);
            if ((await hashFile(await download.path())) !== hash) speed += " DAMAGED";
          } catch {}
          speeds.push(speed);
          if (speed.startsWith("over")) break;
          await receiver.page.getByRole("button", { name: /Remove/ }).first().click();
          await sender.page.getByRole("button", { name: /Remove/ }).first().click();
        }
        const line = `| ${VARIANT} | ${from} to ${to} | ${megabits} | ${(bare / 1e6).toFixed(1)} | ${speeds.join(" / ")} |`;
        console.log(`RESULT ${line}`);
        if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
      });
    });
  }
}
