import { spawn } from "node:child_process";
import { basename, join } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { thisComputer } from "../support/bumblebee";
import type { Device } from "../support/device";
import { hashFile, makeFile } from "../support/files";
import { Hotspot, INTERNET } from "../support/hotspot";
import { expect, test as withDevices } from "../support/test";
import { browserEnv, missing } from "../support/wifi-test";

const HOST = "Phone with the hotspot";
const GUEST = "Phone of the guest";
const PORT = 8080;
const SITE = `http://${INTERNET}:${PORT}`;

/** Two phones, one on the hotspot of the other, with pages from a server on the internet. */
const test = withDevices.extend<{
  hotspot: Hotspot;
  /** Android's browsers don't: without the camera they tell the address towards the internet. */
  hidesAddresses: boolean;
  /** Starts a server on the internet. */
  serve: (program: string, args: string[], env?: Record<string, string>) => Promise<void>;
}>({
  hotspot: async ({ scratch }, use) => {
    if (missing && process.env.CI) throw new Error(`No simulated hotspot: ${missing}`);
    test.skip(missing !== null, missing ?? "");
    const hotspot = new Hotspot(scratch);
    try {
      await use(hotspot);
    } finally {
      hotspot.remove();
    }
  },
  serve: async ({ hotspot }, use) => {
    // Removing the hotspot ends it.
    await use(async (program, args, env) => {
      const server = spawn(hotspot.startScript("internet", program), args, {
        env: { ...process.env, ...env },
        stdio: "ignore",
      });
      server.unref();
      await expect
        .poll(() => run(hotspot, `exec 3<>/dev/tcp/${INTERNET}/${PORT}`), { timeout: 10_000 })
        .toBe(0);
    });
  },
  hidesAddresses: [true, { option: true }],
  browserOf: async ({ hotspot, hidesAddresses }, use) => {
    const browsers: Browser[] = [];
    await use(async (name) => {
      const where = name === HOST ? "host" : "guest";
      const browser = await chromium.launch({
        executablePath: hotspot.startScript(where, chromium.executablePath()),
        env: browserEnv(),
        args: [
          // As with a certificate, without which there is no camera.
          `--unsafely-treat-insecure-origin-as-secure=${SITE}`,
          "--use-fake-device-for-media-stream",
          ...(hidesAddresses ? [] : ["--disable-features=WebRtcHideLocalIpsWithMdns"]),
        ],
      });
      browsers.push(browser);
      return browser;
    });
    await Promise.all(browsers.map((browser) => browser.close()));
  },
});

// Without mobile data the page can't fetch its icon.
test.use({ connectionLossExpected: true });

const run = (hotspot: Hotspot, command: string) =>
  new Promise((done) => {
    spawn(hotspot.startScript("internet", "/bin/bash"), ["-c", command], {
      stdio: "ignore",
    }).once("exit", done);
  });

async function open(device: Device, address: string): Promise<void> {
  await device.page.goto(address);
  const settings = await device.openSettings();
  await settings.getByLabel("This device’s name").fill(device.name);
  await settings.getByRole("button", { name: "Save" }).click();
  await device.closeDialog();
}

/** From now on the person taps Allow when the browser asks for the camera. Otherwise it is refused. */
async function allowsCamera({ page }: Device): Promise<void> {
  // Playwright blocks what is not named.
  const permissions = ["camera", "local-network-access"];
  await page.exposeFunction("allowCamera", () => page.context().grantPermissions(permissions));
  await page.evaluate(() => {
    const devices = navigator.mediaDevices;
    const open = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async (wishes) => {
      await (window as unknown as { allowCamera: () => Promise<void> }).allowCamera();
      return open(wishes);
    };
  });
}

/** Playwright's phones have an Android from before the permission for nearby devices. */
async function hasAndroid17({ page }: Device): Promise<void> {
  await page.evaluate(() => {
    const { userAgentData } = navigator as unknown as { userAgentData: object };
    const newest = { platform: "Android", platformVersion: "17.0.0" };
    Object.assign(Object.getPrototypeOf(userAgentData), {
      getHighEntropyValues: async () => newest,
    });
  });
}

const codeLink = async (page: Page) =>
  (await page.locator(".code-link").textContent({ timeout: 15_000 })) ?? "";

/** Sends the first file. Both codes are passed on as links. */
async function connect(first: Device, second: Device, file: string): Promise<void> {
  await (await first.openChooser()).setFiles(file);
  await withCodes(first, second);
}

/** The first device shows its code already. */
async function withCodes(first: Device, second: Device): Promise<void> {
  // Not a new page: the guest could not load it without the mobile data of the other.
  await second.page.evaluate(
    (link) => {
      location.hash = new URL(link).hash;
    },
    await codeLink(first.page),
  );
  await second.page.getByRole("dialog").getByRole("button", { name: "Receive" }).click();
  await expect(second.page.getByRole("heading", { name: "Now show this" })).toBeVisible();
  const answer = await codeLink(second.page);
  // The camera opens by itself when the first device notices that its code was read.
  const paste = first.page.getByText("Without this camera");
  const next = first.page.getByRole("button", { name: "The other device shows a code" });
  await expect(paste.or(next)).toBeVisible();
  if (await next.isVisible()) await next.click({ timeout: 2000 }).catch(() => {});
  // It opens by itself when the camera was refused.
  const field = first.page.getByLabel("Paste its link");
  await expect(async () => {
    if (!(await field.isVisible())) await paste.click({ timeout: 1000 });
    await expect(field).toBeVisible({ timeout: 500 });
  }).toPass();
  await field.fill(answer);
  await first.page.getByRole("button", { name: "Connect", exact: true }).click();
}

async function arrives(to: Device, file: string): Promise<void> {
  const { path } = await to.accept(basename(file));
  expect(await hashFile(path)).toBe(await hashFile(file));
}

/** To the device that the page names. */
async function sendBack(from: Device, to: Device, file: string): Promise<void> {
  await expect(from.page.getByText(`To ${to.name}`, { exact: true })).toBeVisible();
  await (await from.openChooser()).setFiles(file);
  await arrives(to, file);
}

const pages = (serve: (p: string, a: string[], e?: Record<string, string>) => Promise<void>) =>
  serve(process.execPath, [join(import.meta.dirname, "../support/pages-server.mjs")], {
    HOST: INTERNET,
    PORT: String(PORT),
  });

for (const mobileData of ["on", "off"]) {
  for (const first of [HOST, GUEST]) {
    for (const allows of ["first", "second"]) {
      test(`with mobile data ${mobileData}, ${first} shows the first code, and the ${allows} one allows the camera`, async ({
        hotspot,
        serve,
        newDevice,
        scratch,
      }) => {
        await pages(serve);
        const [one, two] = [
          await newDevice("phone", first),
          await newDevice("phone", first === HOST ? GUEST : HOST),
        ];
        for (const device of [one, two]) await open(device, `${SITE}/bumblebee/`);
        if (mobileData === "off") hotspot.turnMobileDataOff();
        await allowsCamera(allows === "first" ? one : two);
        const there = await makeFile(scratch, "there.jpg", 3_000_000);
        await connect(one, two, there);
        await arrives(two, there);
        await sendBack(two, one, await makeFile(scratch, "back.jpg", 3_000_000));
      });
    }
  }
}

test("without the camera both hear why it can't work", async ({ serve, newDevice, scratch }) => {
  await pages(serve);
  const [host, guest] = [await newDevice("phone", HOST), await newDevice("phone", GUEST)];
  for (const device of [host, guest]) await open(device, `${SITE}/bumblebee/`);
  await connect(host, guest, await makeFile(scratch, "there.jpg", 1000));
  const why = "Allow the camera for this page";
  await expect(host.page.getByRole("dialog")).toContainText(why, { timeout: 30_000 });
  await expect(guest.page.getByRole("dialog")).toContainText(why, { timeout: 60_000 });
  await expect(guest.page.getByText("this code still works")).toBeVisible();
  // That is the reason, so nothing else is suggested.
  for (const { page } of [host, guest])
    await expect(page.getByText("Nearby devices")).toHaveCount(0);
  for (const { page } of [host, guest]) {
    await page.getByText("Details for a problem report").click();
    const report = page.locator(".report");
    await expect(report).toContainText("With codes");
    await expect(report).toContainText("Here: hidden");
    await expect(report).toContainText("There: hidden");
    // As a person does where the button can't copy. New text comes every two seconds.
    await report.dblclick({ position: { x: 10, y: 8 } });
    const selected = () => page.evaluate(() => String(getSelection()).trim());
    const word = await selected();
    expect(word).not.toBe("");
    await page.waitForTimeout(2500);
    expect(await selected()).toBe(word);
    await expect(report).not.toContainText(/\d+\.\d+\.\d+\.\d+ →|\.local/);
  }
});

test("phones that hear nothing of each other learn what to check", async ({
  hotspot,
  serve,
  newDevice,
  scratch,
}) => {
  await pages(serve);
  hotspot.separate();
  const [host, guest] = [await newDevice("phone", HOST), await newDevice("phone", GUEST)];
  for (const device of [host, guest]) await open(device, `${SITE}/bumblebee/`);
  await hasAndroid17(host);
  await host.page.setViewportSize({ width: 360, height: 560 });
  await allowsCamera(host);
  // This denies everything else, as when the person tapped Block.
  await guest.page.context().grantPermissions(["geolocation"]);
  await connect(host, guest, await makeFile(scratch, "there.jpg", 1000));
  await expect(host.page.getByText("On this phone and the other one")).toContainText(
    "Nearby devices",
    { timeout: 30_000 },
  );
  const again = host.page.getByRole("button", { name: "Start again with a new code" });
  await expect(again).toBeInViewport({ ratio: 1 });
  await guest.page.getByText("Scanned, but nothing happens?").click({ timeout: 60_000 });
  const blocked = "The browser blocks this page";
  await expect(guest.page.getByText(blocked)).toBeVisible();
  await expect(host.page.getByText(blocked)).toHaveCount(0);
  // It has an older Android.
  await expect(guest.page.getByText("Nearby devices")).toHaveCount(0);
});

test.describe("as on Android", () => {
  test.use({ hidesAddresses: false });

  test("a hotspot phone that knows only its mobile address is not sent to another network", async ({
    hotspot,
    serve,
    newDevice,
    scratch,
  }) => {
    await pages(serve);
    hotspot.separate();
    const [host, guest] = [await newDevice("phone", HOST), await newDevice("phone", GUEST)];
    for (const device of [host, guest]) {
      await open(device, `${SITE}/bumblebee/`);
      await hasAndroid17(device);
    }
    await allowsCamera(guest);
    await connect(host, guest, await makeFile(scratch, "there.jpg", 1000));
    const box = ({ page }: Device) => page.locator(".notice", { hasText: "Nearby devices" });
    await expect(box(host)).toContainText("On this phone and the other one", { timeout: 30_000 });
    await guest.page.getByText("Scanned, but nothing happens?").click({ timeout: 60_000 });
    await expect(box(guest)).toContainText("On this phone and the other one");
    for (const { page } of [host, guest])
      await expect(page.getByText("different networks")).toHaveCount(0);
    await host.page.getByText("Details for a problem report").click();
    const report = host.page.locator(".report");
    await expect(report).toContainText("Here: mobile 100.…");
    await expect(report).toContainText("There: private 192.168.…");
  });
});

test("files still go when the browser allowed the camera only once", async ({
  serve,
  newDevice,
  scratch,
}) => {
  await pages(serve);
  const [host, guest] = [await newDevice("phone", HOST), await newDevice("phone", GUEST)];
  for (const device of [host, guest]) await open(device, `${SITE}/bumblebee/`);
  await allowsCamera(guest);
  const there = await makeFile(scratch, "there.jpg", 3_000_000);
  await connect(host, guest, there);
  await arrives(guest, there);
  for (const { page } of [host, guest]) {
    await page.context().clearPermissions();
    await page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = () => Promise.reject(new Error("asked again"));
    });
  }
  await sendBack(host, guest, await makeFile(scratch, "again.jpg", 3_000_000));
  await sendBack(guest, host, await makeFile(scratch, "back.jpg", 3_000_000));
});

test("a guest with a new address gets the files, if need be over new codes", async ({
  hotspot,
  serve,
  newDevice,
  scratch,
}) => {
  await pages(serve);
  const [host, guest] = [await newDevice("phone", HOST), await newDevice("phone", GUEST)];
  for (const device of [host, guest]) await open(device, `${SITE}/bumblebee/`);
  await allowsCamera(host);
  const there = await makeFile(scratch, "there.jpg", 1000);
  await connect(host, guest, there);
  await arrives(guest, there);
  hotspot.giveGuestNewAddress();
  const again = await makeFile(scratch, "again.jpg", 1000);
  await (await host.openChooser()).setFiles(again);
  // Now and then the browsers find the new way by themselves.
  const code = host.page.getByRole("dialog").getByText("doesn’t answer");
  const offer = guest.transfer("again.jpg");
  await expect
    .poll(async () => (await code.count()) + (await offer.count()), { timeout: 8000 })
    .toBe(1);
  if (await code.isVisible()) await withCodes(host, guest);
  await arrives(guest, again);
});

test("with a server on the internet the sender is asked when it doesn't work without", async ({
  serve,
  newDevice,
  scratch,
}) => {
  await serve(thisComputer().program, ["introduce", "--port", String(PORT)], {
    BUMBLEBEE_CONFIG_DIR: join(scratch, "config"),
  });
  const [host, guest] = [await newDevice("phone", HOST), await newDevice("phone", GUEST)];
  for (const device of [host, guest]) await open(device, SITE);
  await allowsCamera(host);
  host.sendTo(GUEST);
  const there = await makeFile(scratch, "there.jpg", 3_000_000);
  await host.chooseFiles(there);
  await arrives(guest, there);
});
