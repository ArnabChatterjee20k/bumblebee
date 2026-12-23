import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { TestInfo } from "@playwright/test";
import type { Bumblebee } from "../support/bumblebee";
import type { Device } from "../support/device";
import { makeFile, makeFiles } from "../support/files";
import { PIN } from "../support/test";
import { type AndroidPhone, wait } from "./phone";
import { test } from "./test";

const ME = "Anna’s phone";
let shot = 0;

interface Seen {
  id: string;
  text: string;
  top: number;
  bottom: number;
  x: number;
  y: number;
  native: boolean;
}

async function look(phone: AndroidPhone): Promise<Seen[]> {
  for (let i = 0; i < 6; i++) {
    const xml = await phone.adb("exec-out", "uiautomator dump /dev/tty").catch(() => "");
    if (!xml.includes("<node")) continue;
    return Array.from(xml.matchAll(/<node [^>]*>/g), ([node]) => {
      const value = (name: string) => new RegExp(` ${name}="([^"]*)"`).exec(node)?.[1] ?? "";
      const [l = 0, t = 0, r = 0, b = 0] = (value("bounds").match(/\d+/g) ?? []).map(Number);
      const id = value("resource-id");
      const text = value("text") || value("content-desc");
      return {
        ...{ id, text, top: t, bottom: b, x: (l + r) >> 1, y: (t + b) >> 1 },
        native: id.includes(":id/") || value("package") !== "com.android.chrome",
      };
    }).filter(({ text }) => text);
  }
  return [];
}

const TOOLBAR = /toolbar|location_bar|url_bar|menu_button|home_button|tab_switcher|optional_/;

async function moment(phone: AndroidPhone, info: TestInfo, title: string): Promise<Seen[]> {
  const folder = info.outputPath("moments");
  await mkdir(folder, { recursive: true });
  const name = `${String(++shot).padStart(2, "0")} ${title.replace(/[^\w ]/g, "")}`;
  await phone.screenshot(folder, name);
  const seen = await look(phone);
  const lines = seen
    .filter(({ id }) => !TOOLBAR.test(id))
    .map((s) => `${s.top}-${s.bottom} ${s.native ? `[${s.id.split("/")[1]}] ` : ""}${s.text}`);
  const files = await phone.shell("ls -A /sdcard/Download");
  const page = await phone.device.page.getByRole("listitem").allInnerTexts();
  console.log(
    `=== ${name}\n${[...new Set(lines)].join("\n")}\n--- cards: ${JSON.stringify(page)}\n--- Downloads: ${files.replaceAll("\n", " | ")}`,
  );
  return seen;
}

/** What Chrome asks, answered. */
async function answer(phone: AndroidPhone, info: TestInfo, title: string, keep = "Keep") {
  await wait(4000);
  for (let round = 0; round < 3; round++) {
    const seen = await moment(phone, info, `${title} ${round}`);
    const button = seen.find(
      ({ native, text, id }) =>
        (text === keep && !/^(status|message)$/.test(id)) ||
        (native && /positive_button|button_primary|allow_button/.test(id)),
    );
    if (!button) return;
    console.log(`>>> tap “${button.text}”`);
    await phone.shell(`input tap ${button.x} ${button.y}`);
    await wait(3500);
  }
}

type Way = "Directly" | "Through a computer";

async function give(
  way: Way,
  bare: AndroidPhone,
  laptop: Device,
  info: TestInfo,
  label: string,
  choose: () => Promise<void>,
  keep?: string,
) {
  await laptop.sendTo(ME, way);
  await choose();
  const card = bare.device.transfer(label).first();
  if (way === "Directly") {
    await card.getByRole("button", { name: "Accept", exact: true }).click();
  } else {
    const link = card.getByRole("link", { name: /^Download( all \(\.zip\))?$/ });
    await link.waitFor();
    await moment(bare, info, `${way} ${label} before the tap`);
    await link.click();
  }
  await answer(bare, info, `${way} ${label}`, keep);
  console.log(`--- sender: ${JSON.stringify(await laptop.transfer(label).first().innerText())}`);
}

async function meet(
  bare: AndroidPhone,
  server: Bumblebee,
  newDevice: (kind: "phone" | "computer", name: string) => Promise<Device>,
) {
  await bare.pair(server.address, PIN);
  const laptop = await newDevice("computer", "Ravi’s laptop");
  await laptop.pair(server.address, PIN);
  return laptop;
}

for (const way of ["Directly", "Through a computer"] as const) {
  test(`words: one file of each kind, ${way}`, async ({
    bare,
    server,
    newDevice,
    scratch,
  }, info) => {
    const laptop = await meet(bare, server, newDevice);
    for (const name of ["ticket.pdf", "photo.jpg", "notes.txt", "letter.docx", "game.apk"]) {
      const file = await makeFile(scratch, name, 40_000);
      await give(way, bare, laptop, info, name, () => laptop.chooseFiles(file));
      await bare.device
        .transfer(name)
        .first()
        .getByRole("button", { name: /^Remove/ })
        .click();
      const sure = bare.device.page.getByRole("button", { name: "Delete these files?" });
      if (way === "Through a computer") await sure.click();
      await laptop
        .transfer(name)
        .first()
        .getByRole("button", { name: /^Remove/ })
        .click();
    }
  });

  test(`words: several and a folder, ${way}`, async ({
    bare,
    server,
    newDevice,
    scratch,
  }, info) => {
    const laptop = await meet(bare, server, newDevice);
    const two = await makeFiles(scratch, { "a.jpg": 30_000, "b.jpg": 30_000 });
    await give(way, bare, laptop, info, "a.jpg and 1 more", () => laptop.chooseFiles(two));
    const trip = join(scratch, "Goa trip");
    await makeFiles(trip, { "beach.jpg": 30_000, "day 1/sun.jpg": 30_000 });
    // First refused, then once more.
    await give(way, bare, laptop, info, "Goa trip", () => laptop.chooseFolder(trip), "Discard");
    const again = bare.device
      .transfer("Goa trip")
      .getByRole(way === "Directly" ? "button" : "link", { name: "Download again" });
    await again.click();
    await answer(bare, info, `${way} Goa trip after Discard`);
    await again.click();
    await answer(bare, info, `${way} Goa trip a second time`);
  });

  test(`words: the same file twice, ${way}`, async ({ bare, server, newDevice, scratch }, info) => {
    const laptop = await meet(bare, server, newDevice);
    const photo = await makeFile(scratch, "photo.jpg", 40_000);
    await give(way, bare, laptop, info, "photo.jpg", () => laptop.chooseFiles(photo));
    await bare.device
      .transfer("photo.jpg")
      .first()
      .getByRole(way === "Directly" ? "button" : "link", { name: "Download again" })
      .click();
    await answer(bare, info, `${way} photo.jpg download again`);
    await give(way, bare, laptop, info, "photo.jpg", () => laptop.chooseFiles(photo));
  });
}

test("words: a Chrome that was never allowed anything", async ({
  server,
  newDevice,
  scratch,
  bare,
}, info) => {
  await bare.shell("pm revoke com.android.chrome android.permission.POST_NOTIFICATIONS || true");
  await bare.disconnect();
  process.env.NO_GRANT = "yes";
  await bare.openChrome(ME);
  const laptop = await meet(bare, server, newDevice);
  const file = await makeFile(scratch, "ticket.pdf", 40_000);
  await give("Directly", bare, laptop, info, "ticket.pdf", () => laptop.chooseFiles(file));
});
