import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Browser, test as base, devices, expect } from "@playwright/test";
import { Bumblebee, type Host, thisComputer } from "./bumblebee";
import { Device } from "./device";
import { watchPage } from "./page-checks";

export { expect };
export const PIN = "482913";
export const COMPUTER = "office-pc";

const lines: string[] = [];
const path = (url: string) => new URL(url).pathname;

interface Options {
  /** Set it where a test cuts the connection, because browsers then write errors themselves. */
  connectionLossExpected: boolean;
  phoneScreen: { width: number; height: number };
  /** Environment variables for the computer. */
  serverSettings: Record<string, string>;
}

interface Fixtures {
  /** An empty folder for this test. */
  scratch: string;
  /** Where the computer puts what it receives. */
  saveDir: string;
  /** Where bumblebee runs. */
  host: Host;
  start: (...args: string[]) => Promise<Bumblebee>;
  /** Like `start`, on a computer that knows nothing of the first one's PIN and devices. */
  startOnAnotherComputer: (...args: string[]) => Promise<Bumblebee>;
  /** The computer running `bumblebee serve`. */
  server: Bumblebee;
  /** The browser program a device uses. Here all of them share one. */
  browserOf: (name: string) => Promise<Browser>;
  /** A new browser that knows nothing yet. */
  newDevice: (kind: "phone" | "computer", name: string) => Promise<Device>;
  /** The page on the computer itself, opened with the link from the terminal. */
  pc: Device;
  phone: Device;
  otherPhone: Device;
}

/** Firefox can't pretend to be a phone, but can have the size of one. */
const phoneIn = (browser: Browser) =>
  browser.browserType().name() === "firefox" ? {} : devices["Pixel 7"];

export const serveArgs = (saveDir: string, port = 0) => [
  ...["--dir", saveDir, "--port", String(port), "--pin", PIN, "--name", COMPUTER],
  ...["--no-qr", "--no-discovery"],
];

export const test = base.extend<Options & Fixtures>({
  connectionLossExpected: [false, { option: true }],
  // The narrowest phones people still use.
  phoneScreen: [{ width: 360, height: 740 }, { option: true }],
  serverSettings: [{}, { option: true }],

  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the names of the fixtures here.
  scratch: async ({}, use) => {
    const folder = await mkdtemp(join(tmpdir(), "bumblebee-e2e-"));
    await use(folder);
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  },

  saveDir: async ({ scratch }, use) => {
    const folder = join(scratch, "received");
    await mkdir(folder);
    await use(folder);
  },

  // biome-ignore lint/correctness/noEmptyPattern: as above.
  host: async ({}, use) => use(thisComputer()),

  start: async ({ scratch, host, serverSettings }, use, info) => {
    const running: Bumblebee[] = [];
    await use(async (...args) => {
      const bumblebee = await Bumblebee.start(host, args, join(scratch, "config"), serverSettings);
      running.push(bumblebee);
      return bumblebee;
    });
    await Promise.all(running.map((bumblebee) => bumblebee.kill()));
    lines.push(...running.flatMap((bumblebee) => bumblebee.timeline));
    if (info.status !== info.expectedStatus) {
      console.log(`TIMELINE ${info.title}\n${lines.sort().join("\n")}\nTIMELINE END`);
    }
    lines.length = 0;
  },

  startOnAnotherComputer: async ({ scratch, host, serverSettings }, use) => {
    const running: Bumblebee[] = [];
    await use(async (...args) => {
      const config = join(scratch, "config of another computer");
      const bumblebee = await Bumblebee.start(host, args, config, serverSettings);
      running.push(bumblebee);
      return bumblebee;
    });
    await Promise.all(running.map((bumblebee) => bumblebee.kill()));
  },

  server: async ({ start, saveDir }, use) => {
    await use(await start("serve", ...serveArgs(saveDir)));
  },

  browserOf: async ({ browser }, use) => use(async () => browser),

  newDevice: async ({ browserOf, connectionLossExpected, phoneScreen }, use) => {
    const problems: string[] = [];
    const contexts: { close: () => Promise<void> }[] = [];
    await use(async (kind, name) => {
      const browser = await browserOf(name);
      const context = await browser.newContext(
        kind === "phone" ? { ...phoneIn(browser), viewport: phoneScreen } : {},
      );
      contexts.push(context);
      const page = await context.newPage();
      const note = (what: string) => lines.push(`@${Date.now()} ${kind} ${what}`);
      page.on("request", (r) => note(`> ${r.method()} ${path(r.url())}`));
      page.on("requestfinished", (r) => note(`= ${r.method()} ${path(r.url())}`));
      page.on("requestfailed", (r) => note(`x ${r.method()} ${path(r.url())} ${r.failure()?.errorText}`));
      page.on("websocket", (w) => {
        note(`ws open ${path(w.url())}`);
        w.on("close", () => note("ws close"));
        const type = (text: string | Buffer) => {
          const m = JSON.parse(String(text));
          return `${m.type} ${m.peers?.length ?? ""} ${m.data ? Object.keys(m.data) : ""}`;
        };
        w.on("framesent", (f) => note(`ws > ${type(f.payload)}`));
        w.on("framereceived", (f) => note(`ws < ${type(f.payload)}`));
      });
      page.on("framenavigated", () => note("navigated"));
      await watchPage(page, connectionLossExpected, problems);
      // Leaving in the middle of a transfer asks first.
      page.on("dialog", (dialog) => dialog.accept());
      // Playwright only takes over file choosers while someone listens, and starting takes a moment.
      page.on("filechooser", () => {});
      return new Device(page, name);
    });
    // Before the server stops, which the pages would complain about.
    await Promise.all(contexts.map((context) => context.close()));
    expect(problems, "problems on the pages").toEqual([]);
  },

  pc: async ({ server, newDevice }, use) => {
    const pc = await newDevice("computer", COMPUTER);
    await pc.page.goto(server.ownerLink);
    await pc.isReady();
    await use(pc);
  },

  phone: async ({ server, newDevice }, use) => {
    const phone = await newDevice("phone", "Anna’s phone");
    await phone.pair(server.address, PIN);
    await use(phone);
  },

  otherPhone: async ({ server, newDevice }, use) => {
    const phone = await newDevice("phone", "Ravi’s phone");
    await phone.pair(server.address, PIN);
    await use(phone);
  },
});
