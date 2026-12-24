import { type Browser, chromium, firefox, type Page } from "@playwright/test";
import type { Device } from "../support/device";
import {
  CHUNK,
  contentsOf,
  hashFile,
  inFolder,
  makeFile,
  makeFiles,
  unzip,
} from "../support/files";
import { test as base, expect } from "../support/test";

const PHONE = "Riya’s phone";
const LAPTOP = "Laptop";
const NEXT = "Next: scan its code";

/** Two devices that share nothing, with the page from a server that only has files. */
const test = base.extend<{ laptop: Device }>({
  browserOf: async ({ launchOptions }, use, { project }) => {
    const browsers = new Map<string, Promise<Browser>>();
    await use((name) => {
      const kind = name === LAPTOP && project.name === "firefox" ? firefox : chromium;
      const browser =
        browsers.get(name) ??
        kind.launch({
          ...launchOptions,
          // Browsers hide their address behind a name that is looked up on the Wi-Fi. Here is none.
          firefoxUserPrefs: { "media.peerconnection.ice.obfuscate_host_addresses": false },
        });
      browsers.set(name, browser);
      return browser;
    });
    for (const browser of browsers.values()) await (await browser).close();
  },
  phone: async ({ newDevice, baseURL }, use) => {
    await use(await prepare(await newDevice("phone", PHONE), baseURL ?? ""));
  },
  laptop: async ({ newDevice, baseURL }, use) => {
    await use(await prepare(await newDevice("computer", LAPTOP), baseURL ?? ""));
  },
});

async function prepare(device: Device, address: string): Promise<Device> {
  const { page, name } = device;
  const context = page.context();
  // With it, Chromium tells its address too.
  if (context.browser()?.browserType().name() === "chromium") {
    await context.grantPermissions(["camera"]);
  }
  await context.addInitScript(cameraThatSees);
  await context.addInitScript(countConnections);
  page.on("request", (request) =>
    expect(request.url()).toMatch(
      /^(http:\/\/localhost:|http:\/\/127\.0\.0\.1:7899\/another-site$|data:|blob:)/,
    ),
  );
  await page.goto(address);
  const settings = await device.openSettings();
  await settings.getByLabel("This device’s name").fill(name);
  await settings.getByRole("button", { name: "Save" }).click();
  await device.closeDialog();
  await hasGoneBack(page);
  return device;
}

/** A window that closes goes back in the history, which would undo an address opened right after it. */
const hasGoneBack = (page: Page) => page.waitForFunction(() => !history.state?.window);

/** Runs in the page: a camera in front of a screen that shows the picture `seen`. */
function cameraThatSees(): void {
  if (!navigator.mediaDevices) return; // an empty page
  navigator.mediaDevices.getUserMedia = async () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 720;
    const context = canvas.getContext("2d");
    const image = new Image();
    setInterval(() => {
      const { seen } = window as { seen?: string };
      if (seen && !image.src) image.src = seen;
      context?.fillRect(0, 0, 720, 720);
      if (image.src && image.complete) context?.drawImage(image, 120, 120, 480, 480);
    }, 50);
    return canvas.captureStream(20);
  };
}

/** Runs in the page. */
function countConnections(): void {
  const counted = window as unknown as { connections: number };
  counted.connections = 0;
  window.RTCPeerConnection = class extends RTCPeerConnection {
    constructor(configuration?: RTCConfiguration) {
      super(configuration);
      counted.connections++;
    }
  };
}

const connectionsOf = (page: Page) =>
  page.evaluate(() => (window as unknown as { connections: number }).connections);

const codeLink = async (page: Page) =>
  (await page.locator(".code-link").textContent({ timeout: 15_000 })) ?? "";

/** The first device shows its code, and the second one opens its link. */
async function showBoth(first: Device, second: Device): Promise<void> {
  await first.page.getByRole("button", { name: "Add device" }).click();
  await expect(first.page.getByText("Step 1 of 2")).toBeVisible();
  // Opening a link again that only differs after the # would not load the page.
  await second.page.goto("about:blank");
  await second.page.goto(await codeLink(first.page));
  await second.page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(second.page.getByText("Step 2 of 2")).toBeVisible();
}

async function connect(first: Device, second: Device): Promise<void> {
  await showBoth(first, second);
  const code = second.page.getByRole("img", { name: "QR code for the other device" });
  const seen = await code.getAttribute("src");
  await first.page.getByRole("button", { name: NEXT }).click();
  await first.page.evaluate((picture) => Object.assign(window, { seen: picture }), seen);
  await areConnected(first, second);
}

async function areConnected(one: Device, two: Device): Promise<void> {
  for (const [{ page }, other] of [
    [one, two],
    [two, one],
  ] as const) {
    await expect(page.getByText(`Connected to ${other.name}.`)).toBeVisible();
    await page.getByRole("button", { name: "Choose files to send" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await hasGoneBack(page);
  }
}

test("two devices connect with two codes, and send a file and a folder", async ({
  phone,
  laptop,
  scratch,
}) => {
  await connect(phone, laptop);

  const film = await makeFile(scratch, "beach.mp4", 2 * CHUNK + 1);
  await phone.sendTo(LAPTOP);
  await phone.chooseFiles(film);
  expect(await hashFile((await laptop.accept("beach.mp4")).path)).toBe(await hashFile(film));

  const folder = `${scratch}/Goa trip`;
  await makeFiles(folder, { "one.txt": 10, "sub/two.bin": CHUNK + 1 });
  await laptop.sendTo(PHONE);
  await laptop.chooseFolder(folder);
  const zip = await phone.accept("Goa trip");
  expect(await unzip(zip.path, scratch)).toEqual(inFolder("Goa trip", await contentsOf(folder)));
});

test("after a reload the devices connect again, and only the rest is sent", async ({
  phone,
  laptop,
  scratch,
}) => {
  await connect(phone, laptop);
  const film = await makeFile(scratch, "film.mp4", 8 * CHUNK);
  await phone.stallDirectAfter(3.5 * CHUNK);
  await phone.sendTo(LAPTOP);
  await phone.chooseFiles(film);
  await laptop.transfer("film.mp4").getByRole("button", { name: "Accept", exact: true }).click();
  await expect.poll(() => laptop.progress("film.mp4")).toBe(37);

  await phone.page.reload();
  const lost = laptop.page.getByRole("alert").filter({ hasText: PHONE });
  await expect(lost).toContainText("What has arrived is kept.");
  await connect(phone, laptop);
  await expect(lost).toHaveCount(0);
  await phone.sendTo(LAPTOP);
  await phone.chooseFiles(film);
  expect(await hashFile((await laptop.accept("film.mp4")).path)).toBe(await hashFile(film));
  expect(await phone.sentDirectly()).toBeLessThan(5.1 * CHUNK);
});

test("without a camera, the link of the second code is pasted", async ({ phone, laptop }) => {
  await showBoth(laptop, phone);
  await laptop.page.getByRole("button", { name: NEXT }).click();
  const field = laptop.page.getByLabel("Or paste its link");
  const enter = async (text: string) => {
    await field.fill(text);
    await laptop.page.getByRole("button", { name: "Connect", exact: true }).click();
  };
  await enter("https://example.com/");
  await expect(laptop.page.getByText("not from this page")).toBeVisible();
  await enter(await codeLink(phone.page));
  await areConnected(phone, laptop);
});

for (const where of ["a new tab", "the same tab"]) {
  test(`the link of the second code can be opened in ${where}`, async ({ phone, laptop }) => {
    await showBoth(phone, laptop);
    const link = await codeLink(laptop.page);
    if (where === "a new tab") {
      const tab = await phone.page.context().newPage();
      await tab.goto(link);
      await expect(tab.getByText("Close this tab and go back")).toBeVisible();
    } else await phone.page.goto(link);
    await areConnected(phone, laptop);
  });
}

test("a link with a code contacts nobody before the person agrees", async ({ phone, laptop }) => {
  await phone.page.getByRole("button", { name: "Add device" }).click();
  const link = await codeLink(phone.page);
  await laptop.page.goto("about:blank");
  await laptop.page.goto(link);
  const question = laptop.page.getByText("Connect to the other device?");
  await expect(question).toBeVisible();
  await laptop.page.waitForTimeout(500); // time enough to do it anyway
  expect(await connectionsOf(laptop.page)).toBe(0);
  await laptop.page.getByRole("button", { name: "Not now" }).click();
  await expect(laptop.page.getByRole("dialog")).toHaveCount(0);
  await hasGoneBack(laptop.page);
  expect(await connectionsOf(laptop.page)).toBe(0);

  // The same in a tab that has the page already.
  await laptop.page.goto(link);
  await expect(question).toBeVisible();
  expect(await connectionsOf(laptop.page)).toBe(0);
});

test("a first code that was pasted needs no second question", async ({ phone, laptop }) => {
  for (const { page } of [phone, laptop]) {
    await page.getByRole("button", { name: "Add device" }).click();
    await expect(page.getByText("Step 1 of 2")).toBeVisible();
  }
  const link = await codeLink(phone.page);
  await laptop.page.getByRole("button", { name: NEXT }).click();
  await laptop.page.getByLabel("Or paste its link").fill(link);
  await laptop.page.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(laptop.page.getByText("Go back to the device where you began.")).toBeVisible();
});

test("inside another site the page does not start, and opens by itself", async ({ laptop }) => {
  const { page } = laptop;
  await page.goto("http://127.0.0.1:7899/another-site");
  const frame = page.frameLocator("iframe");
  const link = frame.getByRole("link", { name: "Open bumblebee" });
  await expect(link).toBeVisible();
  await expect(frame.getByRole("button")).toHaveCount(0);
  const opening = page.waitForEvent("popup");
  await link.click();
  const opened = await opening;
  await expect(opened.getByRole("button", { name: "Add device" })).toBeVisible();
});
