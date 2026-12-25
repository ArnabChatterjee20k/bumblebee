import { spawn } from "node:child_process";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { makeFiles } from "../support/files";
import { test } from "../support/test";
import { AndroidPhone, wait } from "./phone";

const began = Date.now();
const say = (title: string, text: string) =>
  console.log(`=== ${((Date.now() - began) / 1000).toFixed(0)} ${title}: ${text}`);
const PORT = 7899;
const SITE = `http://localhost:${PORT}/bumblebee/`;
type What = "files" | "folder" | "many";

test("rounds on two phones", async ({ scratch }) => {
  test.setTimeout(2_700_000);
  const server = spawn("node", ["support/pages-server.mjs"], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: "ignore",
  });
  const host = AndroidPhone.of("emulator-5554");
  const guest = AndroidPhone.of("emulator-5556");
  const both = { host, guest };
  type Name = keyof typeof both;
  const address = async (name: Name) =>
    /inet (\S+)\//.exec(await both[name].shell("ip -4 -o addr show wlan0"))?.[1] ?? "";
  const ping = async () => {
    const there = await address("host");
    const line = await guest.shell(`ping -c 3 -W 2 ${there} 2>&1 | grep packets`).catch(String);
    say("ping", `${there} ${line}`);
  };
  const screenOf = async (page: Page) =>
    (await page.locator("body").innerText({ timeout: 5000 }).catch(String))
      .replace(/https?:\S+/g, "LINK")
      .replace(/\s+/g, " ")
      .slice(0, 600);
  for (const name of ["host", "guest"] as const) {
    const phone = both[name];
    await phone.shell("settings put system screen_off_timeout 1800000; svc power stayon true");
    await phone.wake().catch(() => {});
    const own = join(scratch, name);
    await makeFiles(own, { "movie.mp4": 6_000_000, "note.txt": 12 });
    await phone.adb("push", `${own}/.`, "/sdcard/Download/");
    const trip = join(scratch, name, "Goa trip");
    await makeFiles(trip, {
      "beach.jpg": 300_000,
      "day 1/sunrise.jpg": 200_000,
      "day 2/b.mp4": 4_000_000,
    });
    await phone.adb("push", trip, "/sdcard/Pictures/");
    const many = join(scratch, `${name}-many`, "Many photos");
    await makeFiles(
      many,
      Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`IMG_${1000 + i}.jpg`, 250_000])),
    );
    await phone.adb("push", many, "/sdcard/Pictures/");
  }
  await host.shell("svc wifi disable");
  await wait(4000);
  await host.shell("su 0 cmd wifi start-softap bee-hotspot open");
  await expect.poll(() => address("host"), { timeout: 30_000 }).not.toBe("");
  await expect(async () => {
    await guest.shell("su 0 cmd wifi connect-network bee-hotspot open");
    await wait(4000);
    const [one, two] = [await address("host"), await address("guest")];
    expect(two.split(".").slice(0, 3)).toEqual(one.split(".").slice(0, 3));
  }).toPass({ timeout: 120_000 });
  await ping();

  const open = async (name: Name) => {
    const phone = both[name];
    const { page } = await phone.openChrome(name === "host" ? "Host" : "Guest");
    await phone.adb("reverse", `tcp:${PORT}`, `tcp:${PORT}`);
    await phone.shell("pm grant com.android.chrome android.permission.CAMERA");
    await page.context().grantPermissions(["camera"], { origin: new URL(SITE).origin });
    await expect(() => page.goto(SITE)).toPass();
    page.on("console", (message) => say(`${name} console`, message.text().slice(0, 300)));
    page.on("pageerror", (error) => say(`${name} error`, String(error).slice(0, 300)));
    await page.evaluate(() => {
      const zero = Date.now();
      const note = (what: string) => {
        const w = window as unknown as { seen: string[] };
        w.seen ??= [];
        w.seen.push(`${((Date.now() - zero) / 1000).toFixed(1)} ${what}`);
      };
      for (const type of ["visibilitychange", "freeze", "resume"]) {
        document.addEventListener(type, () => note(`${type} ${document.visibilityState}`));
      }
      addEventListener(
        "change",
        (e) => note(`chosen ${(e.target as HTMLInputElement).files?.length}`),
        true,
      );
    });
    return page;
  };
  /** Goes through whatever Android shows until the page has the files. */
  const pick = async (name: Name, what: What, dwell = 0) => {
    const phone = both[name];
    const { page } = phone.device;
    const start = Date.now();
    const chosen = page.evaluate(
      () =>
        new Promise<number>((done) =>
          addEventListener(
            "change",
            (e) => done((e.target as HTMLInputElement).files?.length ?? -1),
            { capture: true, once: true },
          ),
        ),
    );
    chosen.catch(() => {});
    let count = -1;
    chosen.then(
      (n) => {
        count = n;
      },
      () => {},
    );
    await page
      .getByRole("button", {
        name: what === "files" ? "Choose files" : "Choose folder",
        exact: true,
      })
      .click();
    const taps: string[] = [];
    let isDwelt = false;
    let isPicked = false;
    const folder = what === "many" ? "Many photos" : "Goa trip";
    while (Date.now() - start < 120_000 + dwell && count < 0) {
      const items = await phone.screen().catch(() => []);
      const has = (text: string) =>
        items.find((i) => [i.text, i.about].some((t) => t.toLowerCase() === text.toLowerCase()));
      const tap = async (text: string) => {
        const item = has(text);
        if (!item) return false;
        taps.push(text);
        await phone.shell(`input tap ${item.x} ${item.y}`);
        await wait(1200);
        return true;
      };
      if (has("Choose files") && has("Choose folder")) {
        await wait(500);
        continue; // still the page
      }
      if (!isDwelt && dwell > 0) {
        isDwelt = true;
        await wait(dwell);
      }
      // The emulator is slow at times.
      if (await tap("Wait")) continue;
      if (has("Download file again?")) {
        await tap("Download");
        continue;
      }
      if (await tap("Upload")) continue;
      if (await tap("Allow")) continue;
      if (await tap("Don’t allow")) continue;
      if (what === "files") {
        if (isPicked && ((await tap("Select")) || (await tap("Open")))) continue;
        if (has("movie.mp4")) {
          await phone.holdDown("movie.mp4");
          await wait(500);
          await phone.tap("note.txt");
          isPicked = true;
          continue;
        }
        if (await tap("Files")) continue;
        if (has("Images") && has("Downloads") && (await tap("Downloads"))) continue;
        if (await tap("Show roots")) continue;
      } else {
        if (isPicked && (await tap("Use this folder"))) continue;
        if (!isPicked && (await tap(folder))) {
          isPicked = true;
          continue;
        }
        if (isPicked) {
          say(
            "in the folder",
            items
              .map((i) => i.text || i.about)
              .filter(Boolean)
              .join(" | ")
              .slice(0, 300),
          );
          await wait(1000);
          continue;
        }
        if (await tap("Pictures")) continue;
      }
      say(
        `${name} on screen`,
        items
          .map((i) => i.text || i.about)
          .filter(Boolean)
          .join(" | ")
          .slice(0, 400),
      );
      await wait(1500);
    }
    say(
      `${name} picked`,
      `${what}: ${count} files after ${Math.round((Date.now() - start) / 1000)} s, taps ${taps.slice(0, 12).join(", ")}`,
    );
    if (count < 0) {
      say("screen", (await phone.readScreen()).replace(/\n/g, " | ").slice(0, 600));
      for (let i = 0; i < 3; i++)
        await phone.shell("input keyevent KEYCODE_BACK").then(() => wait(500));
      await phone.shell(
        "am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER com.android.chrome",
      );
    }
    if (count < 0) throw new Error("nothing was picked");
  };
  const linkOf = async (page: Page) =>
    (await page.locator(".code-link").textContent({ timeout: 25_000 })) ?? "";
  const withCodes = async (first: Page, second: Page) => {
    const link = await linkOf(first);
    await second.evaluate((hash) => {
      location.hash = hash;
    }, new URL(link).hash);
    await second
      .getByRole("dialog")
      .getByRole("button", { name: /^(Receive|Connect)$/ })
      .click();
    const answer = await linkOf(second);
    const next = first.getByRole("button", { name: "The other device shows a code" });
    if (await next.isVisible()) await next.click({ timeout: 2000 }).catch(() => {});
    const field = first.getByLabel("Paste its link");
    await expect(async () => {
      if (!(await field.isVisible())) {
        await first.getByText("Without this camera").click({ timeout: 1000 });
      }
      await expect(field).toBeVisible({ timeout: 500 });
    }).toPass({ timeout: 20_000 });
    await field.fill(answer);
    await first.getByRole("button", { name: "Connect", exact: true }).click();
  };
  const dump = async (what: "start" | "read") => {
    for (const name of ["host", "guest"] as const) {
      const phone = both[name];
      if (what === "read") {
        await phone.shell("su 0 pkill -INT tcpdump").catch(() => {});
        await wait(500);
        const lines = await phone
          .shell(
            "su 0 tcpdump -nr /data/local/tmp/d.pcap 2>/dev/null | grep -v ' 53:\\|5353' | awk '{print $2,$3,$4,$5,$6,$7}' | sort | uniq -c | sort -rn | head -14",
          )
          .catch(String);
        say(`${name} packets`, lines.replace(/\s*\n\s*/g, " ; "));
        say(
          `${name} networks`,
          (
            await phone
              .shell(
                "ip -4 -o addr; ip rule | head -30; ip route show table all | grep -i 'wlan\\|ap_\\|eth' | head",
              )
              .catch(String)
          )
            .replace(/\n/g, " ; ")
            .slice(0, 1800),
        );
        say(
          `${name} firewall`,
          (
            await phone
              .shell(
                "dumpsys netpolicy | grep -i 'blocked\\|background' | grep -i \"$(dumpsys package com.android.chrome | grep -m1 -o 'appId=[0-9]*' | cut -d= -f2)\" | head -5",
              )
              .catch(String)
          ).slice(0, 500),
        );
        continue;
      }
      await phone.shell("su 0 pkill -INT tcpdump").catch(() => {});
      await phone
        .shell(
          "su 0 sh -c 'nohup tcpdump -i any -c 20000 -w /data/local/tmp/d.pcap udp >/dev/null 2>&1 &'",
        )
        .catch(() => {});
    }
  };
  let number = 0;
  const round = async (
    from: Name,
    what: What,
    options: { dwell?: number; codes?: boolean } = {},
  ) => {
    const title = `${++number} ${from} sends ${what}${options.dwell ? ` dwell ${options.dwell}` : ""}`;
    const to: Name = from === "host" ? "guest" : "host";
    const sender = both[from].device.page;
    const receiver = both[to].device.page;
    const start = Date.now();
    try {
      await ping();
      say(
        `${title}, before`,
        `sender: ${await screenOf(sender)} || receiver: ${await screenOf(receiver)}`,
      );
      const other = sender.getByRole("button", { name: "Someone else" });
      if (options.codes && (await other.isVisible())) await other.click();
      await dump("start");
      await pick(from, what, options.dwell);
      const code = sender.locator(".code-link");
      const list = sender.getByRole("heading", { name: "Who gets it?" });
      const accept = receiver.getByRole("button", { name: "Accept", exact: true });
      await wait(2500);
      const isCode = (await code.count()) > 0 || (await list.isVisible());
      say(
        `${title}, way`,
        (await code.count()) > 0 ? "code" : (await list.isVisible()) ? "list" : "direct",
      );
      if (isCode) {
        if (await list.isVisible())
          await sender.getByRole("button", { name: "Another device" }).click();
        await withCodes(sender, receiver);
      }
      const before = await receiver.getByText(/^Arrived/).count();
      await accept.first().waitFor({ timeout: 45_000 });
      say(`${title}, offered`, `${Math.round((Date.now() - start) / 1000)} s`);
      await accept.first().click();
      await expect
        .poll(() => receiver.getByText(/^Arrived/).count(), { timeout: 90_000 })
        .toBeGreaterThan(before);
      say(`RESULT ${title}`, `ARRIVED after ${Math.round((Date.now() - start) / 1000)} s`);
    } catch (error) {
      say(`RESULT ${title}`, `FAILED ${String(error).slice(0, 300)}`);
      await dump("read");
      for (const [who, page] of [
        ["sender", sender],
        ["receiver", receiver],
      ] as const) {
        say(`${title} ${who} shows`, await screenOf(page));
        const summary = page.getByText("Details for a problem report").first();
        if (await summary.isVisible().catch(() => false)) {
          await summary.click().catch(() => {});
          await wait(2500);
          say(
            `${title} ${who} details`,
            String(await page.locator(".report").first().textContent().catch(String)),
          );
        }
      }
      await ping();
    }
    for (const page of [sender, receiver]) {
      const seen = await page
        .evaluate(() => {
          const w = window as unknown as { seen: string[] };
          return (w.seen ?? []).splice(0).join("; ");
        })
        .catch(String);
      say(`${title} events`, seen);
      // Close what is open, as a person does before the next one.
      const close = page.getByRole("dialog").getByRole("button", { name: "Close", exact: true });
      if (await close.isVisible().catch(() => false)) await close.click().catch(() => {});
    }
  };
  const session = async (title: string, work: () => Promise<void>) => {
    say("SESSION", title);
    try {
      await open("host");
      await open("guest");
      await work();
    } catch (error) {
      say(`RESULT ${title}`, `TROUBLE ${String(error).slice(0, 500)}`);
    }
    for (const phone of [host, guest]) await phone.disconnect().catch(() => {});
  };
  const reload = async (...names: Name[]) => {
    for (const name of names) await both[name].device.page.goto(SITE);
    await wait(1500);
  };
  const short = (page: Page) =>
    Promise.race([
      screenOf(page).catch(String),
      wait(4000).then(() => "no answer, the page is stopped"),
    ]);
  const PICKING = 27_000;
  const settle = async (
    page: Page,
    title: string,
    who: string,
    start: number,
    last: { text: string },
  ) => {
    const now = (await short(page)).slice(0, 420);
    if (now.replace(/\d+/g, "") !== last.text.replace(/\d+/g, "")) {
      say(`${title}, ${who} after ${Math.round((Date.now() - start) / 1000)} s`, now);
    }
    last.text = now;
  };
  const leave = async (how: "app" | "screen off") => {
    await guest.shell(
      how === "app" ? "am start -a android.settings.SETTINGS" : "input keyevent KEYCODE_SLEEP",
    );
  };
  /** The receiver has another app in front, or its screen off, from about so long before the files are chosen. */
  const receiverAway = async (what: What, how: "app" | "screen off", seconds: number) => {
    const title = `${++number} host sends ${what}, receiver ${how} ${seconds} s`;
    const sender = host.device.page;
    const receiver = guest.device.page;
    let left = 0;
    let isArrived = false;
    let isCode = false;
    try {
      const before = await receiver.getByText(/^Arrived/).count();
      const go = async () => {
        await leave(how);
        left = Date.now();
      };
      const late = PICKING - seconds * 1000;
      if (late > 0) void wait(late).then(go);
      else await go().then(() => wait(-late));
      await pick("host", what);
      const start = Date.now();
      say(
        `${title}, away when chosen`,
        left ? `${Math.round((start - left) / 1000)} s` : "not yet",
      );
      const last = { text: "" };
      while (Date.now() - start < 40_000) {
        await settle(sender, title, "sender", start, last);
        await wait(1000);
      }
      isCode = (await sender.locator(".code-link").count()) > 0;
      say(`${title}, receiver away`, (await short(receiver)).slice(0, 300));
      await guest.shell("input keyevent KEYCODE_WAKEUP");
      await guest.shell("wm dismiss-keyguard");
      await guest.shell(
        "am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER com.android.chrome",
      );
      const back = Date.now();
      const seen = { text: "" };
      const accept = receiver.getByRole("button", { name: "Accept", exact: true });
      while (Date.now() - back < 15_000) {
        await settle(receiver, title, "back, receiver", back, seen);
        await settle(sender, title, "back, sender", back, last);
        if (
          await accept
            .first()
            .isVisible()
            .catch(() => false)
        )
          break;
        await wait(1000);
      }
      if (!(await accept.first().isVisible())) {
        const again = sender.getByRole("button", { name: "Connect again" }).first();
        const code = sender.locator(".code-link");
        if ((await code.count()) === 0 && (await again.isVisible())) await again.click();
        await wait(1500);
        say(`${title}, way on`, (await short(sender)).slice(0, 420));
        if (await sender.getByRole("heading", { name: "Who gets it?" }).isVisible()) {
          await sender.getByRole("button", { name: "Another device" }).click();
        }
        await withCodes(sender, receiver);
      }
      await accept.first().click({ timeout: 45_000 });
      await expect
        .poll(() => receiver.getByText(/^Arrived/).count(), { timeout: 60_000 })
        .toBeGreaterThan(before);
      isArrived = true;
    } catch (error) {
      say(`${title} error`, String(error).slice(0, 200));
      say(`${title}, sender at the end`, (await short(sender)).slice(0, 500));
      say(`${title}, receiver at the end`, (await short(receiver)).slice(0, 500));
      await guest.shell("input keyevent KEYCODE_WAKEUP").catch(() => {});
    }
    say(`RESULT ${title}`, `${isArrived ? "ARRIVED" : "NOT ARRIVED"}, code by itself: ${isCode}`);
  };
  for (const how of ["app", "screen off"] as const) {
    for (const seconds of [10, 30, 120]) {
      await session(`receiver ${how} ${seconds}`, async () => {
        await round("host", "files");
        await receiverAway("folder", how, seconds);
      });
    }
  }
  server.kill();
});
