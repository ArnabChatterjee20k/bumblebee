import { spawn } from "node:child_process";
import { join } from "node:path";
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
  browserOf: async ({ hotspot }, use) => {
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
  await page.exposeFunction("allowCamera", () => page.context().grantPermissions(["camera"]));
  await page.evaluate(() => {
    const devices = navigator.mediaDevices;
    const open = devices.getUserMedia.bind(devices);
    devices.getUserMedia = async (wishes) => {
      await (window as unknown as { allowCamera: () => Promise<void> }).allowCamera();
      return open(wishes);
    };
  });
}

const codeLink = async (page: Page) =>
  (await page.locator(".code-link").textContent({ timeout: 15_000 })) ?? "";

/** Both codes, passed on as links. */
async function connect(first: Device, second: Device): Promise<void> {
  await first.page.getByRole("button", { name: "Add device" }).click();
  // Not a new page: the guest could not load it without the mobile data of the other.
  await second.page.evaluate(
    (link) => {
      location.hash = new URL(link).hash;
    },
    await codeLink(first.page),
  );
  await second.page.getByRole("button", { name: "Connect", exact: true }).click();
  const answer = await codeLink(second.page);
  await first.page.getByRole("button", { name: "Next: scan its code" }).click();
  await first.page.getByLabel("Or paste its link").fill(answer);
  await first.page.getByRole("button", { name: "Connect", exact: true }).click();
}

async function send(from: Device, to: Device, file: string): Promise<void> {
  const name = file.split("/").pop() ?? "";
  await from.chooseFiles(file);
  const { path } = await to.accept(name);
  expect(await hashFile(path)).toBe(await hashFile(file));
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
        await connect(one, two);
        for (const device of [one, two]) {
          await expect(device.page.getByText("Connected to")).toBeVisible();
          await device.closeDialog();
        }
        await send(one, two, await makeFile(scratch, "there.jpg", 3_000_000));
        await send(two, one, await makeFile(scratch, "back.jpg", 3_000_000));
      });
    }
  }
}

test("without the camera both hear why it can't work", async ({ serve, newDevice }) => {
  await pages(serve);
  const [host, guest] = [await newDevice("phone", HOST), await newDevice("phone", GUEST)];
  for (const device of [host, guest]) await open(device, `${SITE}/bumblebee/`);
  await connect(host, guest);
  const why = "Allow the camera for this page";
  await expect(host.page.getByRole("dialog")).toContainText(why, { timeout: 30_000 });
  await expect(guest.page.getByRole("dialog")).toContainText(why, { timeout: 60_000 });
  await expect(guest.page.getByText("it still works")).toBeVisible();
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
  await connect(host, guest);
  for (const { page } of [host, guest]) {
    await expect(page.getByText("Connected to")).toBeVisible();
    await page.context().clearPermissions();
    await page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = () => Promise.reject(new Error("asked again"));
    });
  }
  for (const device of [host, guest]) await device.closeDialog();
  await send(host, guest, await makeFile(scratch, "there.jpg", 3_000_000));
  await send(guest, host, await makeFile(scratch, "back.jpg", 3_000_000));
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
  await host.sendTo(GUEST);
  await send(host, guest, await makeFile(scratch, "there.jpg", 3_000_000));
});
