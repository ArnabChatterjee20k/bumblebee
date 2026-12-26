import { basename, join } from "node:path";
import { type Browser, chromium, firefox, type Locator, type Page } from "@playwright/test";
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
const NEXT = "The other device shows a code";
const FIRST = "Scan this with the other device";
const SECOND = "Now show this to the other device";

/** Two devices that share nothing, with the page from a server that only has files. */
const test = base.extend<{ laptop: Device }>({
  browserOf: async ({ launchOptions }, use, { project }) => {
    const browsers = new Map<string, Promise<Browser>>();
    await use((name) => {
      const inFirefox = { firefox: LAPTOP, "firefox on the phone": PHONE }[project.name];
      const kind = name === inFirefox ? firefox : chromium;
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
      /^(http:\/\/localhost:|http:\/\/127\.0\.0\.1:7899\/another-site|data:|blob:)/,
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
      if (seen && image.src !== seen) image.src = seen;
      context?.fillRect(0, 0, 720, 720);
      if (seen && image.complete) context?.drawImage(image, 120, 120, 480, 480);
    }, 50);
    return canvas.captureStream(20);
  };
}

/** Runs in the page. */
function countConnections(): void {
  // In Chrome the page makes its connections in empty frames.
  const isFrame = location.href === "about:blank" && parent !== window;
  const counted = (isFrame ? parent : window) as unknown as { connections: number };
  if (!isFrame) counted.connections = 0;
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

/** Chooses files, and the code for them shows by itself. */
async function send(device: Device, files: string | string[]): Promise<void> {
  await (await device.openChooser()).setFiles(files);
  await expect(device.page.getByRole("heading", { name: FIRST })).toBeVisible();
}

/** The camera app of the second device opens the code of the first one. */
async function openCode(first: Device, second: Device): Promise<void> {
  // Opening a link again that only differs after the # would not load the page.
  await second.page.goto("about:blank");
  await second.page.goto(await codeLink(first.page));
  await receiveButton(second.page).click();
  await expect(second.page.getByRole("heading", { name: SECOND })).toBeVisible();
}

const receiveCard = (page: Page) => page.getByRole("button", { name: "Receive", exact: true });

const receiveButton = (page: Page) =>
  page.getByRole("dialog").getByRole("button", { name: "Receive", exact: true });

/** Opens the code of another device in the page that is there already. */
async function openInWindow(device: Device, from: Device): Promise<void> {
  await device.page.goto(await codeLink(from.page));
  await device.page
    .getByRole("dialog")
    .getByRole("button", { name: /^(Receive|Connect)$/ })
    .click();
}

/** Holds the camera of one device in front of the code of another. */
async function look(device: Device, at: Device): Promise<void> {
  const code = at.page.getByRole("img", { name: "QR code for the other device" });
  const seen = await code.getAttribute("src");
  await device.page.evaluate((picture) => Object.assign(window, { seen: picture }), seen);
}

/** Sends a file to a device that is not connected yet, with the cameras in the page. */
async function connect(from: Device, to: Device, file: string): Promise<void> {
  await send(from, file);
  await to.page.getByRole("button", { name: "Receive", exact: true }).click();
  await look(to, from);
  await expect(to.page.getByRole("heading", { name: SECOND })).toBeVisible();
  // Its camera opened by itself. Firefox only tells later that its code was read.
  const next = from.page.getByRole("button", { name: NEXT });
  if (from.page.context().browser()?.browserType().name() === "firefox") await next.click();
  await expect(from.page.getByLabel("What the camera sees")).toBeVisible();
  await look(from, to);
  await isOffered(from, to, file);
}

async function isOffered(from: Device, to: Device, file: string): Promise<void> {
  await expect(to.transfer(basename(file))).toContainText("wants to send you");
  for (const { page } of [from, to]) {
    await page.evaluate(() => Object.assign(window, { seen: undefined }));
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await hasGoneBack(page);
  }
}

test("the page deletes what it kept about other devices for more than a day", async ({ phone }) => {
  const { page } = phone;
  const kept = () => page.evaluate(() => localStorage.getItem("bumblebee.secrets"));
  await page.evaluate(() => {
    const [hour, now] = [60 * 60_000, Date.now()];
    const secrets = [
      ["recent", now - hour],
      ["old", now - 25 * hour],
    ];
    localStorage.setItem("bumblebee.secrets", JSON.stringify(secrets));
  });
  await page.reload();
  await expect(receiveCard(page)).toBeVisible();
  expect(await kept()).toContain("recent");
  expect(await kept()).not.toContain("old");
});

test("two devices connect with two codes, and send a file and a folder", async ({
  phone,
  laptop,
  scratch,
}) => {
  const film = await makeFile(scratch, "beach.mp4", 2 * CHUNK + 1);
  await connect(phone, laptop, film);
  // The codes say already who it is, so the number takes no room.
  const [mine, theirs] = [phone, laptop].map((device) =>
    device.transfer("beach.mp4").getByText(/^\d{3} \d{3}$/),
  );
  await expect(theirs as Locator).toBeHidden();
  for (const device of [phone, laptop]) {
    await device.transfer("beach.mp4").getByText("Check that it’s them").click();
  }
  await expect(theirs as Locator).toHaveText((await (mine as Locator).textContent()) ?? "");
  expect(await hashFile((await laptop.accept("beach.mp4")).path)).toBe(await hashFile(film));

  const folder = `${scratch}/Goa trip`;
  await makeFiles(folder, { "one.txt": 10, "sub/two.bin": CHUNK + 1 });
  // They stay connected, and the other one sends with one tap.
  await expect(
    laptop.page.getByRole("button", { name: "Choose folder" }),
  ).toHaveAccessibleDescription(new RegExp(`^To ${PHONE}`));
  await (await laptop.openChooser("Choose folder")).setFiles(folder);
  const zip = await phone.accept("Goa trip");
  expect(await unzip(zip.path, scratch)).toEqual(inFolder("Goa trip", await contentsOf(folder)));
});

test("after a reload the devices connect again, and only the rest is sent", async ({
  phone,
  laptop,
  scratch,
}) => {
  const film = await makeFile(scratch, "film.mp4", 8 * CHUNK);
  await phone.stallDirectAfter(3.5 * CHUNK);
  await connect(phone, laptop, film);
  await laptop.transfer("film.mp4").getByRole("button", { name: "Accept", exact: true }).click();
  await expect.poll(() => laptop.progress("film.mp4")).toBe(37);

  await phone.page.reload();
  const lost = laptop.page.getByRole("alert").filter({ hasText: PHONE });
  await expect(lost).toContainText("What has arrived is kept.");
  // It was accepted before, and the sender proves that it is the same one.
  const download = laptop.page.waitForEvent("download", { timeout: 60_000 });
  await send(phone, film);
  await openInWindow(laptop, phone);
  await finishWith(phone, laptop.page);
  expect(await hashFile(await (await download).path())).toBe(await hashFile(film));
  await expect(lost).toHaveCount(0);
  expect(await phone.sentDirectly()).toBeLessThan(5.1 * CHUNK);
});

test("without a camera, the links are pasted", async ({ phone, laptop, scratch }) => {
  const film = await makeFile(scratch, "film.mp4", 100);
  await send(laptop, film);
  await phone.page.getByRole("button", { name: "Receive", exact: true }).click();
  const paste = async ({ page }: Device, text: string) => {
    const field = page.getByLabel("Paste its link");
    if (!(await field.isVisible())) await page.getByText("Without this camera").click();
    await field.fill(text);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
  };
  await paste(phone, "https://example.com/");
  await expect(phone.page.getByText("not from this page")).toBeVisible();
  // A code that the person reads or pastes needs no further question.
  await paste(phone, await codeLink(laptop.page));
  await expect(phone.page.getByRole("heading", { name: SECOND })).toBeVisible();
  const camera = laptop.page.getByLabel("What the camera sees");
  const next = laptop.page.getByRole("button", { name: NEXT });
  await expect(camera.or(next)).toBeVisible();
  if (await next.isVisible()) await next.click();
  await paste(laptop, await codeLink(phone.page));
  await isOffered(laptop, phone, film);
});

test("the keyboard alone gets from Receive to the code and back", async ({
  phone,
  laptop,
  scratch,
}) => {
  await send(phone, await makeFile(scratch, "film.mp4", 100));
  const { page } = laptop;
  const receive = page.getByRole("button", { name: "Receive", exact: true });
  await receive.focus();
  await page.keyboard.press("Enter");
  await look(laptop, phone);
  // The step before is gone, so the keyboard and a screen reader start at the new title.
  await expect(page.getByRole("heading", { name: SECOND })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(receive).toBeFocused();
});

test("everything fits a small phone, also with text twice as large", async ({
  phone,
  laptop,
  scratch,
}) => {
  const { page } = phone;
  await page.setViewportSize({ width: 320, height: 568 });
  for (const name of ["Choose files", "Choose folder", "Receive", "Settings"]) {
    await expect(page.getByRole("button", { name })).toBeInViewport({ ratio: 1 });
  }
  const fits = async () => {
    for (const box of ["html", "dialog"]) {
      const { inside, width } = await page
        .locator(box)
        .evaluate(({ scrollWidth, clientWidth }) => ({ inside: scrollWidth, width: clientWidth }));
      expect(inside, box).toBeLessThanOrEqual(width);
    }
  };
  await send(phone, await makeFile(scratch, `${"long name ".repeat(12)}.mp4`, 100));
  // The code is on the screen without scrolling.
  await expect(page.getByRole("img", { name: "QR code for the other device" })).toBeInViewport({
    ratio: 1,
  });
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "200%";
  });
  await fits();
  await openCode(phone, laptop);
  await expect(page.getByLabel("What the camera sees")).toBeVisible();
  await fits();
});

for (const where of ["a new tab", "the same tab"]) {
  test(`the link of the second code can be opened in ${where}`, async ({
    phone,
    laptop,
    scratch,
  }) => {
    const film = await makeFile(scratch, "film.mp4", 100);
    await send(phone, film);
    await openCode(phone, laptop);
    const link = await codeLink(laptop.page);
    if (where === "a new tab") {
      const tab = await phone.page.context().newPage();
      await tab.goto(link);
      await expect(tab.getByText("Close this tab and go back")).toBeVisible();
    } else await phone.page.goto(link);
    await isOffered(phone, laptop, film);
  });
}

test("a link with a code contacts nobody before the person agrees", async ({
  phone,
  laptop,
  scratch,
}) => {
  await send(phone, await makeFile(scratch, "film.mp4", 100));
  const link = await codeLink(phone.page);
  await laptop.page.goto("about:blank");
  await laptop.page.goto(link);
  const question = laptop.page.getByText("Get files from the other device?");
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
  expect(await connectionsOf(phone.page)).toBe(1); // so it does count
});

test("two people who both tapped Send connect too, and both get asked", async ({
  phone,
  laptop,
  scratch,
}) => {
  await send(phone, await makeFile(scratch, "from-phone.txt", 100));
  await send(laptop, await makeFile(scratch, "from-laptop.txt", 100));
  await laptop.page.getByRole("button", { name: NEXT }).click();
  await look(laptop, phone);
  await expect(laptop.page.getByRole("heading", { name: SECOND })).toBeVisible();
  await phone.page.goto(await codeLink(laptop.page));
  await expect(laptop.transfer("from-phone.txt")).toContainText("wants to send you");
  await expect(phone.transfer("from-laptop.txt")).toContainText("wants to send you");
});

test("inside another site the page does not start, and opens by itself", async ({
  phone,
  laptop,
  scratch,
}) => {
  await send(phone, await makeFile(scratch, "film.mp4", 100));
  const code = (await codeLink(phone.page)).split("#c=")[1];
  const { page } = laptop;
  await page.goto(`http://127.0.0.1:7899/another-site?${code}`);
  const frame = page.frameLocator("iframe");
  const link = frame.getByRole("link", { name: "Open bumblebee" });
  await expect(link).toBeVisible();
  await expect(frame.getByRole("button")).toHaveCount(0);
  await page.waitForTimeout(500); // time enough to connect anyway
  const inside = page.frames().find((one) => one !== page.mainFrame());
  expect(await inside?.evaluate(() => (window as { connections?: number }).connections)).toBe(0);
  const opening = page.waitForEvent("popup");
  await link.click();
  const opened = await opening;
  await expect(opened.getByRole("button", { name: "Choose files" })).toBeVisible();
});

/** The laptop reads the second code from this page. */
async function finishWith(laptop: Device, page: Page): Promise<void> {
  await expect(page.getByRole("heading", { name: SECOND })).toBeVisible();
  await laptop.page.goto(await codeLink(page));
}

const connectButton = (page: Page) => page.getByRole("button", { name: "Connect", exact: true });

test.describe("a cut", () => {
  test.use({ connectionLossExpected: true });
  for (const sender of ["phone", "laptop"] as const) {
    test(`after the network was away, “Connect again” goes on with what the ${sender} sent`, async ({
      phone,
      laptop,
      scratch,
    }) => {
      test.slow(); // browsers take a while to notice
      await phone.slowDown(30_000_000); // before connecting, or being offline would do nothing
      const [from, to] = sender === "phone" ? [phone, laptop] : [laptop, phone];
      const film = await makeFile(scratch, "film.mp4", 8 * CHUNK);
      await from.stallDirectAfter(3.5 * CHUNK);
      await connect(from, to, film);
      await to.transfer("film.mp4").getByRole("button", { name: "Accept", exact: true }).click();
      await expect.poll(() => to.progress("film.mp4")).toBe(37);
      await phone.goOffline();
      for (const { page } of [phone, laptop]) {
        await expect(page.getByRole("button", { name: "Connect again" })).toBeVisible({
          timeout: 60_000,
        });
      }
      await expect(from.transfer("film.mp4")).toContainText("Connect the devices again");
      await expect(from.transfer("film.mp4")).not.toContainText("Trying again");
      await phone.goOnline();
      await from.letDirectGoOn();

      const download = to.page.waitForEvent("download", { timeout: 90_000 });
      // Whoever sends shows the code again.
      await from.page.getByRole("button", { name: "Connect again" }).click();
      await expect(from.page.getByRole("heading", { name: FIRST })).toBeVisible();
      const tab = await to.page.context().newPage();
      await tab.goto(await codeLink(from.page));
      await expect(tab.getByText("go back to that tab")).toBeVisible();
      await expect(tab.getByText("could not start")).toHaveCount(0);
      await connectButton(to.page).click();
      await finishWith(from, to.page);
      // Nothing is in front of the transfer that goes on.
      await expect(to.page.getByRole("dialog")).toHaveCount(0);
      await expect(to.transfer("film.mp4")).toBeInViewport();
      expect(await hashFile(await (await download).path())).toBe(await hashFile(film));
      await expect(from.transfer("film.mp4")).toContainText("Everything arrived");
      await expect(from.page.getByText(`To ${to.name}`, { exact: true })).toBeVisible();
    });
  }
});

test("the person can receive in the new tab instead", async ({ phone, laptop, scratch }) => {
  await phone.stallDirectAfter(0);
  await connect(phone, laptop, await makeFile(scratch, "film.mp4", CHUNK));
  await laptop.transfer("film.mp4").getByRole("button", { name: "Accept", exact: true }).click();
  await laptop.page.getByRole("button", { name: "Someone else" }).click();
  const note = await makeFile(scratch, "note.txt", 100);
  await (await laptop.openChooser()).setFiles(note);
  await laptop.page.getByRole("button", { name: "Another device" }).click();
  await expect(laptop.page.getByRole("heading", { name: FIRST })).toBeVisible();
  const tab = await phone.page.context().newPage();
  await tab.goto(await codeLink(laptop.page));
  await tab.getByRole("button", { name: "Connect here" }).click();
  await receiveButton(tab).click();
  await finishWith(laptop, tab);
  await expect(tab.getByRole("listitem", { name: "note.txt" })).toContainText("wants to send you");
});

test("two tabs with a transfer each say which one it is, and only one connects", async ({
  phone,
  laptop,
  newDevice,
  baseURL,
  scratch,
}) => {
  test.slow();
  const tablet = await prepare(await newDevice("computer", "Tablet"), baseURL ?? "");
  const takes = async (from: Device, page: Page, name: string) => {
    await from.stallDirectAfter(0);
    await send(from, await makeFile(scratch, name, CHUNK));
    await page.goto("about:blank");
    await page.goto(await codeLink(from.page));
    if (page !== laptop.page) await page.getByRole("button", { name: "Connect here" }).click();
    await receiveButton(page).click();
    await finishWith(from, page);
    const card = page.getByRole("listitem", { name });
    await card.getByRole("button", { name: "Accept", exact: true }).click();
    await expect(card).toContainText("Receiving");
  };
  await takes(phone, laptop.page, "film.mp4");
  const second = await laptop.page.context().newPage();
  await takes(tablet, second, "song.mp3");

  await phone.page.getByRole("button", { name: "Someone else" }).click();
  await (await phone.openChooser()).setFiles(await makeFile(scratch, "note.txt", 100));
  await phone.page.getByRole("button", { name: "Another device" }).click();
  await expect(phone.page.getByRole("heading", { name: FIRST })).toBeVisible();
  const opened = await laptop.page.context().newPage();
  await opened.goto(await codeLink(phone.page));
  const asks = (page: Page) => page.getByRole("dialog", { name: "Receive" });
  await expect(asks(laptop.page)).toContainText(`Not finished here: film.mp4 from ${phone.name}`);
  await expect(asks(second)).toContainText("Not finished here: song.mp3 from Tablet");
  await expect(opened.getByText("Keep this tab open until then")).toBeVisible();
  await connectButton(laptop.page).click();
  await expect(asks(second)).toHaveCount(0);
  await expect(opened.getByText("Keep this tab open until then")).toHaveCount(0);
  await finishWith(phone, laptop.page);
  await expect(laptop.transfer("note.txt")).toContainText("wants to send you");
});

test("a transfer that was cut off goes on in the new tab, where only the rest is sent", async ({
  phone,
  laptop,
  scratch,
}) => {
  const film = await makeFile(scratch, "film.mp4", 8 * CHUNK);
  await phone.stallDirectAfter(3.5 * CHUNK);
  await connect(phone, laptop, film);
  await laptop.transfer("film.mp4").getByRole("button", { name: "Accept", exact: true }).click();
  await expect.poll(() => laptop.progress("film.mp4")).toBe(37);
  await phone.page.reload();
  await expect(laptop.transfer("film.mp4")).toContainText("ended");
  await send(phone, film);
  const tab = await laptop.page.context().newPage();
  await tab.goto(await codeLink(phone.page));
  await tab.getByRole("button", { name: "Connect here" }).click();
  await receiveButton(tab).click();
  await finishWith(phone, tab);
  const card = tab.getByRole("listitem", { name: "film.mp4" });
  await expect(card).toContainText("37% of it is here already");
  const download = tab.waitForEvent("download");
  await card.getByRole("button", { name: "Accept", exact: true }).click();
  expect(await hashFile(await (await download).path())).toBe(await hashFile(film));
  await expect(laptop.transfer("film.mp4")).toContainText("goes on in another tab");
});

test("a tab with a transfer that nobody goes on with leaves later codes to new tabs", async ({
  phone,
  laptop,
  scratch,
}) => {
  await phone.stallDirectAfter(CHUNK);
  await connect(phone, laptop, await makeFile(scratch, "film.mp4", 3 * CHUNK));
  await laptop.transfer("film.mp4").getByRole("button", { name: "Accept", exact: true }).click();
  await expect(laptop.transfer("film.mp4")).toContainText("Receiving");
  await phone.page.reload();
  await expect(laptop.transfer("film.mp4")).toContainText("ended");
  await send(phone, await makeFile(scratch, "note.txt", 100));
  const tab = await laptop.page.context().newPage();
  // The phone may have stopped the old tab, so only the new one knows how late it is.
  await tab.clock.install({ time: Date.now() + 6 * 60_000 });
  await tab.goto(await codeLink(phone.page));
  await receiveButton(tab).click();
  await finishWith(phone, tab);
  await expect(tab.getByRole("listitem", { name: "note.txt" })).toContainText("wants to send you");
});

test("a first code that was opened twice works with either second code", async ({
  phone,
  laptop,
  newDevice,
  baseURL,
  scratch,
}) => {
  const film = await makeFile(scratch, "film.mp4", 100);
  await send(phone, film);
  const link = await codeLink(phone.page);
  const newer = await prepare(await newDevice("computer", "Tablet"), baseURL ?? "");
  for (const { page } of [laptop, newer]) {
    await page.goto("about:blank");
    await page.goto(link);
    await receiveButton(page).click();
    await expect(page.getByRole("heading", { name: SECOND })).toBeVisible();
  }
  await phone.page.waitForTimeout(3000); // so that the older one has reached the phone
  await phone.page.goto(await codeLink(newer.page));
  await isOffered(phone, newer, film);
});

test("when the browser fails to start a connection, the page tries again by itself", async ({
  phone,
  scratch,
}) => {
  const { page } = phone;
  await page.addInitScript(() => {
    const { prototype } = RTCPeerConnection;
    const start = prototype.setLocalDescription;
    const startOrFail = async function (this: RTCPeerConnection, ...wanted: unknown[]) {
      const { failures } = sessionStorage; // one for all frames
      if (failures > 0) {
        sessionStorage.failures = failures - 1;
        throw new DOMException("Failed to execute 'setLocalDescription'", "OperationError");
      }
      return Reflect.apply(start, this, wanted);
    };
    Object.assign(prototype, { setLocalDescription: startOrFail });
  });
  await page.reload();
  const fail = (times: number) =>
    page.evaluate((times) => {
      sessionStorage.failures = times;
    }, times);
  const code = page.getByRole("img", { name: "QR code" });
  await fail(1);
  await send(phone, await makeFile(scratch, "film.mp4", 100));
  await expect(code).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.failures)).toBe("0");

  await page.getByRole("button", { name: "Close" }).click();
  await fail(2);
  await (await phone.openChooser()).setFiles(await makeFile(scratch, "song.mp3", 100));
  const alert = page.getByRole("dialog").getByRole("alert");
  await expect(alert).toContainText("The browser could not start the connection.");
  await expect(alert).not.toContainText("Failed to execute");
  await page.getByText("Details for a problem report").click();
  await expect(page.locator(".report")).toContainText("s OperationError, ");
  await expect(page.locator(".report")).not.toContainText("Failed to execute");
  await page.getByRole("button", { name: "Start again with a new code" }).click();
  await expect(code).toBeVisible();
});

test("a person may take a minute to scan the second code", async ({ phone, laptop, scratch }) => {
  test.slow();
  const film = await makeFile(scratch, "film.mp4", 100);
  await send(phone, film);
  await openCode(phone, laptop);
  const { page } = laptop;
  await page.setViewportSize({ width: 360, height: 560 });
  // Whoever has the details open keeps them, with what is selected in them.
  await page.getByText("Details for a problem report").click();
  const report = page.locator(".report");
  await expect(report).toContainText("made its code");
  await report.evaluate((element) => getSelection()?.selectAllChildren(element));
  const selected = () => page.evaluate(() => getSelection()?.toString().trim());
  const text = await selected();
  expect(text).toContain("made its code");
  const calm = page.getByText("Take your time: this code still works.");
  await expect(calm).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("dialog").getByRole("alert")).toHaveCount(0);
  await expect(report).toBeVisible();
  expect(await selected()).toBe(text);

  // On a small phone too, all that matters is seen together.
  await page.getByRole("dialog").evaluate((dialog) => {
    for (const element of [dialog, ...dialog.querySelectorAll("*")]) element.scrollTop = 0;
  });
  const more = page.getByText("Scanned, but nothing happens?");
  const code = page.getByRole("img", { name: "QR code" });
  for (const seen of [calm, more, code]) await expect(seen).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 740, height: 330 });
  expect((await code.boundingBox())?.width).toBeGreaterThanOrEqual(200);
  await page.setViewportSize({ width: 360, height: 560 });
  await more.click();
  await expect(page.getByText("The devices could not reach each other")).toBeInViewport();
  // Nothing is wrong yet: the phone already answers, it only doesn't know this code.
  await expect(page.getByText("Nearby devices")).toHaveCount(0);
  await page.waitForTimeout(15_000);
  await phone.page.goto(await codeLink(laptop.page));
  await isOffered(phone, laptop, film);
});

test("after a reload the sender hears that the same files go on", async ({
  phone,
  laptop,
  scratch,
}) => {
  await phone.stallDirectAfter(0);
  await connect(phone, laptop, await makeFile(scratch, "film.mp4", CHUNK));
  await laptop.transfer("film.mp4").getByRole("button", { name: "Accept", exact: true }).click();
  await expect(phone.transfer("film.mp4")).toContainText("Sending");
  await phone.page.reload();
  await expect(phone.transfer("film.mp4")).toContainText(
    `choose the same files again under “Send”, and connect ${LAPTOP} again.`,
  );
});

test("the receiver isn’t asked to connect again for files that were started again and arrived", async ({
  phone,
  laptop,
  scratch,
}) => {
  const film = await makeFile(scratch, "film.mp4", 2 * CHUNK);
  await laptop.stallDirectAfter(1.5 * CHUNK);
  await connect(laptop, phone, film);
  await phone.transfer("film.mp4").getByRole("button", { name: "Accept", exact: true }).click();
  await expect.poll(() => phone.progress("film.mp4")).toBe(50);

  // What the sender noted is gone, so it can't go on.
  await laptop.page.evaluate(() => void indexedDB.deleteDatabase("bumblebee-direct"));
  await laptop.page.reload();
  await send(laptop, film);
  await openInWindow(phone, laptop);
  await finishWith(laptop, phone.page);
  const { page } = phone;
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Accept", exact: true }).click();
  expect(await hashFile(await (await download).path())).toBe(await hashFile(film));
  const old = page.getByRole("listitem").filter({ hasText: "The same files have arrived from" });
  await expect(old).toContainText(`from a device called ${LAPTOP}`);
  await expect(page.getByText(/Connecting to .* again/)).toHaveCount(0);
  await expect(page.getByText("ended. What has arrived")).toHaveCount(0);
  await expect(old.getByRole("button")).toHaveText(["Cancel", "Connect again"]);
  // The other device has nothing left to connect for.
  await old.getByRole("button", { name: "Connect again" }).click();
  await expect(page.getByRole("dialog")).toContainText("No such button there?");
  await phone.closeDialog();
  await old.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Stop receiving?" }).click();
  await expect(old).toHaveCount(0);
  await expect(page.getByText("ended. What has arrived")).toHaveCount(0);
});

test("files chosen for one device never go to another that came meanwhile", async ({
  phone,
  laptop,
  newDevice,
  baseURL,
  scratch,
}) => {
  const twin = await prepare(await newDevice("computer", LAPTOP), baseURL ?? "");
  await connect(phone, laptop, await makeFile(scratch, "one.txt", 100));
  await laptop.accept("one.txt");
  await expect(phone.transfer("one.txt")).toContainText("Everything arrived");
  const chooser = await phone.openChooser();
  await laptop.page.close();
  await expect(phone.page.getByText("Tap Send or Receive to connect.")).toBeVisible();
  await connect(twin, phone, await makeFile(scratch, "two.txt", 100));
  await chooser.setFiles(await makeFile(scratch, "three.txt", 100));
  await expect(phone.page.getByRole("heading", { name: "Who gets it?" })).toBeVisible();
  await expect(phone.transfer("three.txt")).toHaveCount(0);
  await phone.page.getByRole("dialog").getByRole("button", { name: LAPTOP }).click();
  await expect(twin.transfer("three.txt")).toContainText("wants to send you");
});

test("a page that may store nothing more still sends", async ({
  newDevice,
  laptop,
  baseURL,
  scratch,
}, { project }) => {
  test.skip(project.name !== "chromium", "Only Chromium can be told how much a page may store.");
  const film = await makeFile(scratch, "film.mp4", 2 * CHUNK);
  const phone = await newDevice("phone", "Tara’s phone");
  const { page } = phone;
  // Before the page is opened, because Chrome goes on for a while with what it counted before.
  const session = await page.context().newCDPSession(page);
  const { origin } = new URL(baseURL ?? "");
  await session.send("Storage.overrideQuotaForOrigin", { origin, quotaSize: 1 });
  await prepare(phone, baseURL ?? "");
  await phone.stallDirectAfter(1.5 * CHUNK);
  await connect(phone, laptop, film);
  const card = phone.transfer("film.mp4");
  const told = card.getByText("Keep this page open until everything has arrived.");
  await expect(told).toBeVisible();
  await laptop.transfer("film.mp4").getByRole("button", { name: "Accept", exact: true }).click();
  await expect.poll(() => laptop.progress("film.mp4")).toBe(50);

  // After a reload it starts from the beginning, as the page said.
  await page.reload();
  await send(phone, film);
  await openInWindow(laptop, phone);
  await finishWith(phone, laptop.page);
  await expect(laptop.page.getByText("film.mp4", { exact: true }).first()).toBeVisible();
  const saved = await laptop.accept("film.mp4");
  expect(await hashFile(saved.path)).toBe(await hashFile(film));
  expect(await phone.sentDirectly()).toBeGreaterThan(2 * CHUNK - 1);
  await expect(card).toContainText("Everything arrived");
  await expect(told).toHaveCount(0);
});

/** The name of a device with its mark, as it says it itself. */
async function markedName({ page }: Device): Promise<string> {
  const line = page.getByText(/ #[0-9A-F]{4} to send to this device/);
  return /choose (.+ #[0-9A-F]{4}) to send/.exec((await line.textContent()) ?? "")?.[1] ?? "";
}

/** Two computers of one name, connected to the phone, and offered one.txt and two.txt. */
async function connectTwins(phone: Device, laptop: Device, twin: Device, scratch: string) {
  await connect(phone, laptop, await makeFile(scratch, "one.txt", 100));
  await phone.page.getByRole("button", { name: "Someone else" }).click();
  await (await phone.openChooser()).setFiles(await makeFile(scratch, "two.txt", 100));
  await phone.page.getByRole("button", { name: "Another device" }).click();
  await openInWindow(twin, phone);
  await finishWith(phone, twin.page);
  await expect(twin.transfer("two.txt")).toContainText("wants to send you");
  return [await markedName(laptop), await markedName(twin)] as const;
}

test("two devices of the same name can be told apart", async ({
  phone,
  laptop,
  newDevice,
  baseURL,
  scratch,
}) => {
  const twin = await prepare(await newDevice("computer", LAPTOP), baseURL ?? "");
  const [first, second] = await connectTwins(phone, laptop, twin, scratch);
  expect(first).not.toBe(second);
  await expect(phone.transfer("one.txt")).toContainText(`To ${first}, directly`);
  await expect(phone.transfer("two.txt")).toContainText(`Waiting for ${second} to accept`);
  await (await phone.openChooser()).setFiles(await makeFile(scratch, "three.txt", 100));
  const list = phone.page.getByRole("dialog");
  for (const name of [first, second])
    await expect(list.getByRole("button", { name })).toHaveCount(1);
  await list.getByRole("button", { name: second }).click();
  await expect(twin.transfer("three.txt")).toContainText("wants to send you");
  await expect(laptop.transfer("three.txt")).toHaveCount(0);
});

test("what a sleeping device sent goes on after its namesake sent the same files", async ({
  phone,
  laptop,
  newDevice,
  baseURL,
  scratch,
}) => {
  test.slow();
  const twin = await prepare(await newDevice("computer", LAPTOP), baseURL ?? "");
  const [first, second] = await connectTwins(phone, laptop, twin, scratch);
  const { page } = phone;
  const film = await makeFile(scratch, "film.mp4", 2 * CHUNK);
  await laptop.stallDirectAfter(1.5 * CHUNK);
  await (await laptop.openChooser()).setFiles(film);
  await page.getByRole("button", { name: "Accept", exact: true }).click();
  await expect.poll(() => phone.progress("film.mp4")).toBe(50);

  // Gone from the list, but its page still has the files.
  await laptop.page.evaluate(() => dispatchEvent(new PageTransitionEvent("pagehide")));
  const told = page.getByRole("alert").filter({ hasText: "ended" });
  await expect(told).toContainText(first);

  await (await twin.openChooser()).setFiles(film);
  const fromTwin = page.waitForEvent("download");
  await page.getByRole("button", { name: "Accept", exact: true }).click();
  expect(await hashFile(await (await fromTwin).path())).toBe(await hashFile(film));
  const old = page.getByRole("listitem").filter({ hasText: "The same files have arrived from" });
  await expect(old).toContainText(`From ${first}, directly`);
  await expect(old).toContainText(`from a device called ${second}`);
  await expect(told).toHaveCount(0);

  await laptop.letDirectGoOn();
  const fromFirst = page.waitForEvent("download");
  await laptop.page.getByRole("button", { name: "Connect again" }).click();
  await old.getByRole("button", { name: "Connect again" }).click();
  await openInWindow(phone, laptop);
  await finishWith(laptop, page);
  expect(await hashFile(await (await fromFirst).path())).toBe(await hashFile(film));
  await expect(laptop.transfer("film.mp4")).toContainText("Everything arrived");
  await expect(old).toHaveCount(0);
});

test("files for a device that doesn't answer are not offered to the other one of its name", async ({
  phone,
  laptop,
  newDevice,
  baseURL,
  scratch,
}) => {
  const twin = await prepare(await newDevice("computer", LAPTOP), baseURL ?? "");
  const [first, second] = await connectTwins(phone, laptop, twin, scratch);
  await (await phone.openChooser()).setFiles(await makeFile(scratch, "three.txt", 100));
  // Its page does nothing for a while, as when it is asleep.
  const asleep = laptop.page.evaluate(() => {
    const end = Date.now() + 9000;
    while (Date.now() < end);
  });
  await phone.page.getByRole("dialog").getByRole("button", { name: first }).click();
  const card = phone.transfer("three.txt");
  await expect(card).toContainText(`${first} doesn’t answer`);
  await phone.closeDialog();
  await expect(card.getByRole("button", { name: "Connect again" })).toBeVisible();
  await expect(card.getByRole("button", { name: /^Send to/ })).toHaveCount(0);
  await expect(phone.page.getByRole("alert").filter({ hasText: "ended" })).toContainText(first);
  await expect(phone.page.getByText(`To ${second}`, { exact: true })).toBeVisible();
  await asleep;
  await card.getByRole("button", { name: "Connect again" }).click();
  await phone.page.getByRole("dialog").getByRole("button", { name: "Another device" }).click();
  await openInWindow(laptop, phone);
  await finishWith(phone, laptop.page);
  await expect(laptop.transfer("three.txt")).toContainText("wants to send you");
  await expect(twin.transfer("three.txt")).toHaveCount(0);
});

test("the message that a connection ended can be closed", async ({ phone, laptop, scratch }) => {
  const { page } = phone;
  const told = page.getByRole("alert").filter({ hasText: "ended" });
  const close = told.getByRole("button", { name: "Got it" });
  // The other device comes back without anything that proves who it is.
  const comeBack = async () => {
    await laptop.page.evaluate(() => localStorage.removeItem("bumblebee.secrets"));
    await laptop.page.reload();
  };
  await connect(phone, laptop, await makeFile(scratch, "one.txt", 100));
  await laptop.accept("one.txt");
  await expect(phone.transfer("one.txt")).toContainText("Everything arrived");
  await comeBack();
  await expect(told).toContainText(`The connection to ${LAPTOP} ended.`);
  await close.focus();
  await page.keyboard.press("Enter");
  await expect(told).toHaveCount(0);
  // The keyboard goes on in the page.
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Choose files" })).toBeFocused();

  await connect(phone, laptop, await makeFile(scratch, "two.txt", 100));
  await laptop.accept("two.txt");
  await comeBack();
  await expect(close).toBeVisible();
  await close.click();
  await expect(told).toHaveCount(0);
});

test("the message stays while a transfer needs that device", async ({ phone, laptop, scratch }) => {
  const film = await makeFile(scratch, "film.mp4", CHUNK);
  await phone.stallDirectAfter(0);
  await connect(phone, laptop, film);
  await laptop.transfer("film.mp4").getByRole("button", { name: "Accept", exact: true }).click();
  await expect(phone.transfer("film.mp4")).toContainText("Sending");
  await laptop.page.reload();
  const told = phone.page.getByRole("alert").filter({ hasText: "ended" });
  const close = told.getByRole("button", { name: "Got it" });
  await expect(phone.transfer("film.mp4")).toContainText("Connect the devices again");
  await expect(told.getByRole("button", { name: "Connect again" })).toBeVisible();
  await expect(close).toHaveCount(0);
  const card = phone.transfer("film.mp4");
  await card.getByRole("button", { name: "Cancel" }).click();
  await card.getByRole("button", { name: "Stop sending?" }).click();
  await close.click();
  await expect(told).toHaveCount(0);
});

test("files chosen for a device go to it after it was reloaded and connected again", async ({
  phone,
  laptop,
  scratch,
}) => {
  await connect(phone, laptop, await makeFile(scratch, "one.txt", 100));
  await laptop.accept("one.txt");
  await expect(phone.transfer("one.txt")).toContainText("Everything arrived");
  const chooser = await phone.openChooser();
  await laptop.page.reload();
  await expect(phone.page.getByText("Tap Send or Receive to connect.")).toBeVisible();
  await connect(laptop, phone, await makeFile(scratch, "two.txt", 100));
  await chooser.setFiles(await makeFile(scratch, "three.txt", 100));
  await expect(laptop.transfer("three.txt")).toContainText("wants to send you");
});

test("a first code opened in a tab with the window open is asked about there", async ({
  phone,
  laptop,
  scratch,
}) => {
  const film = await makeFile(scratch, "film.mp4", 100);
  await send(phone, film);
  for (const button of ["Receive", "Settings"]) {
    await laptop.page.getByRole("button", { name: button, exact: true }).click();
    await laptop.page.goto(await codeLink(phone.page));
    await laptop.page.waitForTimeout(500); // a window that closes by itself does it late
    await expect(receiveButton(laptop.page)).toBeVisible();
    await laptop.page.getByRole("button", { name: "Not now" }).click();
    await expect(laptop.page.getByRole("dialog")).toHaveCount(0);
    await hasGoneBack(laptop.page);
  }
  await laptop.page.goto(await codeLink(phone.page));
  await receiveButton(laptop.page).click();
  await finishWith(phone, laptop.page);
  await isOffered(phone, laptop, film);
});

test("a tab finds the code for it also when it didn't hear of it", async ({
  phone,
  laptop,
  scratch,
}) => {
  const film = await makeFile(scratch, "film.mp4", 100);
  await send(phone, film);
  await openCode(phone, laptop);
  await phone.page.evaluate(() => {
    addEventListener("storage", (event) => event.stopImmediatePropagation(), true);
    const read = Storage.prototype.getItem;
    const start = performance.now();
    Storage.prototype.getItem = function (key) {
      return this === localStorage && performance.now() - start < 3000
        ? null
        : read.call(this, key);
    };
  });
  const tab = await phone.page.context().newPage();
  await tab.goto(await codeLink(laptop.page));
  await isOffered(phone, laptop, film);
  await expect(tab.getByText("Close this tab and go back")).toBeVisible();
});

/** How many entries of this tab Back would go through. */
const depth = (page: Page) =>
  page.evaluate(() => {
    const { navigation } = window as unknown as {
      navigation?: { currentEntry: { index: number } };
    };
    return navigation?.currentEntry.index;
  });

test("a first code opened over the settings is asked about, and closing leaves nothing for Back", async ({
  phone,
  laptop,
  scratch,
}) => {
  const { page } = laptop;
  await send(phone, await makeFile(scratch, "film.mp4", 100));
  const link = await codeLink(phone.page);
  const before = await depth(page);
  await laptop.openSettings();
  await page.waitForFunction(() => history.state?.window);
  await page.goto(link);
  await expect(receiveButton(page)).toBeVisible();
  await page.waitForTimeout(500); // a window that closes by itself does it late
  await expect(receiveButton(page)).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await hasGoneBack(page);
  expect(await depth(page)).toBe(before);
});

for (const window of ["Settings", "Receive", "Send"]) {
  test(`${window} closes once, with Back, Escape and its button`, async ({ phone, scratch }) => {
    const { page } = phone;
    const before = await depth(page);
    const ways = [
      () => page.goBack(),
      () => page.keyboard.press("Escape"),
      () => page.getByRole("button", { name: "Close" }).click(),
    ];
    const film = await makeFile(scratch, "film.mp4", 100);
    for (const close of [...ways, ...ways]) {
      if (window === "Send") await send(phone, film);
      else await page.getByRole("button", { name: window, exact: true }).click();
      await page.waitForFunction(() => history.state?.window);
      await close();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await hasGoneBack(page);
      await page.waitForTimeout(100); // a second step back would come late
      expect(await depth(page)).toBe(before);
    }
  });
}

test("a tab that passed on a second code takes a first one later", async ({
  phone,
  laptop,
  scratch,
}) => {
  const film = await makeFile(scratch, "film.mp4", 100);
  await send(phone, film);
  await openCode(phone, laptop);
  const tab = await phone.page.context().newPage();
  await tab.goto(await codeLink(laptop.page));
  await expect(tab.getByText("Close this tab and go back")).toBeVisible();
  await isOffered(phone, laptop, film);

  await laptop.page.getByRole("button", { name: "Someone else" }).click();
  await (await laptop.openChooser()).setFiles(film);
  await laptop.page.getByRole("button", { name: "Another device" }).click();
  await tab.goto(await codeLink(laptop.page));
  await tab.getByRole("button", { name: "Connect here" }).or(receiveButton(tab)).click();
});

const heading = (device: Device, name: string) => device.page.getByRole("heading", { name });

test("after “Someone else” dropped files are asked about, also when a file window was open before", async ({
  phone,
  laptop,
  scratch,
}) => {
  await connect(phone, laptop, await makeFile(scratch, "one.txt", 100));
  await phone.openChooser(); // and closed again without files
  await phone.page.getByRole("button", { name: "Someone else" }).click();
  await phone.dropOnly([await makeFile(scratch, "two.txt", 100)]);
  await expect(heading(phone, "Who gets it?")).toBeVisible();
  await expect(phone.transfer("two.txt")).toHaveCount(0);
});

test("files dropped while the code shows are the ones that are sent", async ({
  phone,
  laptop,
  scratch,
}) => {
  await send(phone, await makeFile(scratch, "old.txt", 100));
  const newer = await makeFile(scratch, "new.txt", 100);
  const link = await codeLink(phone.page);
  await phone.dropOnly([newer]);
  await expect(phone.page.getByText("Sends new.txt")).toBeVisible();
  expect(await codeLink(phone.page)).toBe(link);
  await openCode(phone, laptop);
  const tab = await phone.page.context().newPage();
  await tab.goto(await codeLink(laptop.page));
  await isOffered(phone, laptop, newer);
  await expect(laptop.transfer("old.txt")).toHaveCount(0);
});

test("a tap on Receive never sends files", async ({ phone, laptop, scratch }) => {
  const browser = laptop.page.context().browser()?.browserType().name();
  test.skip(browser !== "chromium", "Only Chromium can be told to drop files.");
  const film = await makeFile(scratch, "film.mp4", 100);
  const mine = await makeFile(scratch, "mine.txt", 100);
  await send(phone, film);
  const question = heading(laptop, "Get files from the other device?");
  const chooser = await laptop.openChooser();
  await laptop.page.goto(await codeLink(phone.page));
  await expect(question).toBeVisible();
  await laptop.dropOnly([mine]);
  await laptop.page.waitForTimeout(300);
  await expect(question).toBeVisible();

  // Files from a window that was open before are for sending, so the question is over.
  await chooser.setFiles(mine);
  await expect(heading(laptop, FIRST)).toBeVisible();
  await expect(receiveButton(laptop.page)).toHaveCount(0);
  await laptop.closeDialog();

  await laptop.page.goto(await codeLink(phone.page));
  await receiveButton(laptop.page).click();
  await expect(heading(laptop, SECOND)).toBeVisible();
  await laptop.dropOnly([mine]);
  await finishWith(phone, laptop.page);
  await isOffered(phone, laptop, film);
  await expect(phone.transfer("mine.txt")).toHaveCount(0);
});

test("an offer from one device doesn't end connecting to another", async ({
  phone,
  laptop,
  newDevice,
  baseURL,
  scratch,
}) => {
  const one = await makeFile(scratch, "one.txt", 100);
  await connect(phone, laptop, one);
  await laptop.accept("one.txt");
  const tablet = await prepare(await newDevice("phone", "Tablet"), baseURL ?? "");
  const film = await makeFile(scratch, "film.mp4", 100);
  await send(tablet, film);
  await openInWindow(laptop, tablet);
  await expect(heading(laptop, SECOND)).toBeVisible();
  await (await phone.openChooser()).setFiles(await makeFile(scratch, "two.txt", 100));
  await expect(laptop.page.getByRole("dialog")).toContainText("wants to send you two.txt");
  await finishWith(tablet, laptop.page);
  await isOffered(tablet, laptop, film);
  await expect(laptop.transfer("two.txt")).toContainText("wants to send you");
});

test("two people who both tapped Send and scan each other get on", async ({
  phone,
  laptop,
  scratch,
}) => {
  await send(phone, await makeFile(scratch, "from-phone.txt", 100));
  await send(laptop, await makeFile(scratch, "from-laptop.txt", 100));
  const codes = new Map<Device, string>();
  for (const device of [phone, laptop]) codes.set(device, await codeLink(device.page));
  const paste = async ({ page }: Device, link: string) => {
    await page.getByText("Without this camera").click();
    await page.getByLabel("Paste its link").fill(link);
    await connectButton(page).click();
  };
  for (const { page } of [phone, laptop]) await page.getByRole("button", { name: NEXT }).click();
  await Promise.all([paste(phone, codes.get(laptop) ?? ""), paste(laptop, codes.get(phone) ?? "")]);
  for (const device of [phone, laptop]) await expect(heading(device, SECOND)).toBeVisible();
  // As the text on the other one says.
  await phone.page.getByRole("button", { name: NEXT }).click();
  await look(phone, laptop);
  await expect(laptop.transfer("from-phone.txt")).toContainText("wants to send you");
  await expect(phone.transfer("from-laptop.txt")).toContainText("wants to send you");
});

test("a camera that reads nothing gets a hint and details, and still works", async ({
  phone,
  laptop,
  scratch,
}) => {
  test.slow();
  const { page } = phone;
  await page.setViewportSize({ width: 360, height: 560 });
  const film = await makeFile(scratch, "film.mp4", 100);
  await send(phone, film);
  await openCode(phone, laptop);
  const next = page.getByRole("button", { name: NEXT });
  const camera = page.getByLabel("What the camera sees");
  await expect(camera.or(next)).toBeVisible();
  if (await next.isVisible()) await next.click();
  await expect(camera).toBeVisible();
  const hint = page.getByText("No code read yet");
  const details = page.getByText("Details for a problem report");
  await expect(hint).toHaveCount(0);
  await expect(details).toHaveCount(0);
  await expect(hint).toBeInViewport({ ratio: 1, timeout: 30_000 });
  await expect(camera).toBeInViewport({ ratio: 1 });
  await details.click();
  await expect(page.locator(".report")).toContainText("made its code");

  await page.getByRole("button", { name: "Back to my code" }).click();
  await expect(details).toBeVisible();
  await next.click();
  await expect(camera).toBeVisible();
  await look(phone, laptop);
  await isOffered(phone, laptop, film);
});

/** As when memory is short: the page hears nothing of its end, but its tab keeps what it stored. */
async function throwAwayWhileChoosing(phone: Device, button?: string): Promise<void> {
  await phone.page.evaluate(() => {
    addEventListener("pagehide", (event) => event.stopImmediatePropagation(), { capture: true });
  });
  await phone.openChooser(button);
  await phone.page.reload();
}

test("a page that the browser throws away while files are chosen says so", async ({
  phone,
  laptop,
  scratch,
}) => {
  const { page } = phone;
  const film = await makeFile(scratch, "film.mp4", 100);
  await connect(phone, laptop, film);
  await throwAwayWhileChoosing(phone, "Choose folder");
  const told = page.getByRole("alert").filter({ hasText: "Android closed this page" });
  await expect(told).toContainText("while you were choosing a folder");
  await expect(told).toContainText("What you chose was not sent.");
  await expect(told).toContainText("The connection to Laptop ended too.");
  // It is said once.
  await page.reload();
  await expect(receiveCard(page)).toBeVisible();
  await expect(told).toHaveCount(0);
});

test("choosing goes on after the page was thrown away", async ({ phone, scratch }) => {
  const { page } = phone;
  await throwAwayWhileChoosing(phone);
  const told = page.getByRole("alert").filter({ hasText: "Android closed this page" });
  await expect(told).not.toContainText("connection");
  const again = await phone.openChooser("Choose the files again");
  await again.setFiles(await makeFile(scratch, "film.mp4", 100));
  await expect(page.getByRole("heading", { name: FIRST })).toBeVisible();
  await expect(told).toHaveCount(0);
});

test("a reload, a closed window and a choice are no reason to say that", async ({
  phone,
  scratch,
}) => {
  const { page } = phone;
  const told = page.getByText("closed this page");
  await phone.openChooser();
  await page.reload();
  await expect(receiveCard(page)).toBeVisible();
  await expect(told).toHaveCount(0);

  const noted = () => page.evaluate(() => sessionStorage.getItem("bumblebee.choosing"));
  await phone.openChooser();
  expect(await noted()).not.toBeNull();
  await page.locator("input[type=file]").first().dispatchEvent("cancel");
  expect(await noted()).toBeNull();
  await send(phone, await makeFile(scratch, "film.mp4", 100));
  expect(await noted()).toBeNull();
});

/** Runs in the page: what Chrome does when nobody knows when a file was changed. */
const withoutDates = () =>
  void Object.defineProperty(File.prototype, "lastModified", { get: () => Date.now() });

test("a file without a date is never mixed with another of the same name and size", async ({
  phone,
  laptop,
  scratch,
}) => {
  await phone.page.context().addInitScript(withoutDates);
  await phone.page.reload();
  const backup = await makeFile(scratch, "backup.db", 8 * CHUNK);
  await phone.stallDirectAfter(3.5 * CHUNK);
  await connect(phone, laptop, backup);
  const card = laptop.transfer("backup.db");
  await card.getByRole("button", { name: "Accept", exact: true }).click();
  await expect.poll(() => laptop.progress("backup.db")).toBe(37);

  await phone.page.reload();
  await makeFile(scratch, "backup.db", 8 * CHUNK);
  await send(phone, backup);
  await openInWindow(laptop, phone);
  await finishWith(phone, laptop.page);
  const accept = card.getByRole("button", { name: "Accept", exact: true });
  const { path } = await laptop.download(accept);
  expect(await hashFile(path)).toBe(await hashFile(backup));
});

test("a folder whose files have no date arrives", async ({ phone, laptop, scratch }) => {
  const { page } = phone;
  await page.evaluate(withoutDates);
  const album = join(scratch, "Goa trip");
  await makeFiles(album, { "beach.jpg": 300_000, "day 1/boat.jpg": 200_000 });
  await (await phone.openChooser("Choose folder")).setFiles(album);
  await page.locator(".code-link").waitFor({ state: "attached" });
  await openCode(phone, laptop);
  await phone.page.goto(await codeLink(laptop.page));
  await expect(laptop.transfer("Goa trip")).toContainText("wants to send you");
  const saved = await laptop.accept("Goa trip");
  expect(await unzip(saved.path, scratch)).toEqual(inFolder("Goa trip", await contentsOf(album)));
});

/** Runs in the page: what it offers from now on doesn't fit together. */
function offerNonsense(): void {
  const { stringify } = JSON;
  JSON.stringify = (value, ...others: []) =>
    stringify(value, ...others)?.replace(/"modified":\d+/, '"modified":7');
}

test("nobody is told to reload while files arrive", async ({ phone, laptop, scratch }) => {
  await phone.stallDirectAfter(3.5 * CHUNK);
  await connect(phone, laptop, await makeFile(scratch, "film.mp4", 8 * CHUNK));
  await laptop.transfer("film.mp4").getByRole("button", { name: "Accept", exact: true }).click();
  await expect.poll(() => laptop.progress("film.mp4")).toBe(37);
  await phone.page.evaluate(offerNonsense);
  await (await phone.openChooser()).setFiles(await makeFile(scratch, "song.mp3", 100));
  const told = laptop.page.getByRole("alert").filter({ hasText: "tried to send something" });
  await expect(told).toContainText("Ask for the files as a zip.");
  await expect(told).not.toContainText("reload");
});

test("both people hear of an offer that can't be right", async ({ phone, laptop, scratch }) => {
  await phone.page.evaluate(offerNonsense);
  await send(phone, await makeFile(scratch, "film.mp4", 100));
  await openCode(phone, laptop);
  await phone.page.goto(await codeLink(laptop.page));
  await expect(phone.transfer("film.mp4")).toContainText("Laptop can’t take these files");
  // Where the person looks: this window waits for the files.
  const told = laptop.page.getByRole("dialog").getByRole("alert");
  await expect(told).toContainText(
    "Riya’s phone tried to send something that this page can’t take. Ask for the files as a zip.",
  );
  await expect(told.locator(".untrusted")).toHaveText("Riya’s phone");
  await told.getByRole("button", { name: "Got it" }).click();
  await expect(laptop.page.getByText("tried to send something")).toHaveCount(0);
});

test("the hint at the camera waits for the picture, and moves nothing", async ({ phone }) => {
  const { page } = phone;
  await page.clock.install();
  await page.evaluate(() => {
    const { mediaDevices } = navigator;
    const ask = mediaDevices.getUserMedia.bind(mediaDevices);
    mediaDevices.getUserMedia = async (wanted) => {
      await new Promise<void>((allow) => Object.assign(window, { allow }));
      return ask(wanted);
    };
  });
  const hint = page.getByText("No code read yet");
  const status = page.locator(".viewfinder").getByRole("status");
  const places = () =>
    page.evaluate(() =>
      [...document.querySelectorAll("dialog :is(h2, h3, video, button, summary)")].map(
        (element) => [element.textContent, element.getBoundingClientRect().top],
      ),
    );
  for (const [width, height] of [
    [360, 560],
    [412, 780],
    [740, 330],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.getByRole("button", { name: "Receive", exact: true }).click();
    await page.waitForFunction(() => "allow" in window);
    await page.clock.fastForward(30_000);
    await expect(hint).toHaveCount(0);
    await page.evaluate(() => {
      const { allow } = window as unknown as { allow: () => void };
      Reflect.deleteProperty(window, "allow");
      allow();
    });
    await page.waitForFunction(() => (document.querySelector("video")?.videoWidth ?? 0) > 0);
    await expect(status).toBeEmpty();
    await expect(status).toBeAttached();
    const before = await places();
    await page.clock.fastForward(21_000);
    await expect(status).toHaveText(
      "No code read yet. Move closer or back, or wipe the lens.", // right from too near and too far
    );
    const heightOf = async (part: Locator) => (await part.boundingBox())?.height ?? 0;
    const picture = page.getByLabel("What the camera sees");
    expect(await heightOf(status)).toBeLessThan((await heightOf(picture)) / 2);
    // The details come after everything else.
    expect((await places()).slice(0, before.length)).toEqual(before);
    await page.getByRole("button", { name: "Close" }).click();
    await expect(status).toHaveCount(0);
  }
});

test("the page says which version it is, and offers a newer one when nothing is lost by it", async ({
  phone,
  laptop,
  scratch,
}) => {
  const { page } = phone;
  let published = "25 December, 17:40 UTC (f310b91)";
  let asked = 0;
  await page.route(/\/bumblebee\/$/, async (route) => {
    asked++;
    const response = await route.fetch();
    const html = (await response.text()).replace(/<meta name="bumblebee-version".*/, "");
    const version = `<meta name="bumblebee-version" content="${published}" />`;
    await route.fulfill({ response, body: html.replace("</head>", `${version}</head>`) });
  });
  /** Resolves when it has the answer, and so would have told of it. */
  const comeBack = async () => {
    const answer = page.waitForResponse(/\/bumblebee\/$/);
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await (await answer).finished();
    await page.waitForTimeout(300);
  };
  const newer = page.getByText("There is a newer version of this page.");
  const reload = page.getByRole("button", { name: "Reload" });
  await page.reload();
  await expect(receiveCard(page)).toBeVisible();
  await comeBack();
  await expect(newer).toHaveCount(0);
  const settings = await phone.openSettings();
  await expect(settings.getByText("Version of 25 December, 17:40 UTC (f310b91)")).toBeVisible();
  await phone.closeDialog();

  published = "26 December, 08:05 UTC (0123abc)";
  const before = await receiveCard(page).boundingBox();
  await comeBack();
  await expect(newer).toBeVisible();
  expect(await receiveCard(page).boundingBox()).toEqual(before);
  await reload.click();
  await expect(newer).toHaveCount(0);
  await phone.openSettings();
  await expect(settings.getByText("Version of 26 December, 08:05 UTC (0123abc)")).toBeVisible();
  await phone.closeDialog();

  published = "27 December, 09:00 UTC (4567def)";
  await comeBack();
  await expect(newer).toBeVisible();
  const film = await makeFile(scratch, "film.mp4", 100);
  await send(laptop, film);
  await receiveCard(page).click();
  await look(phone, laptop);
  await page.getByText("Details for a problem report").click();
  await expect(page.locator(".report")).toContainText(
    "Version of 26 December, 08:05 UTC (0123abc)",
  );
  await laptop.page.getByRole("button", { name: NEXT }).or(laptop.page.locator("video")).waitFor();
  const next = laptop.page.getByRole("button", { name: NEXT });
  if (await next.isVisible()) await next.click();
  await look(laptop, phone);
  await isOffered(laptop, phone, film);
  await expect(newer).toHaveCount(0);
  const askedUntilNow = asked;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.waitForTimeout(1000);
  expect(asked).toBe(askedUntilNow);
});

test("without a camera the other way is there at once", async ({ phone, laptop }) => {
  for (const { page } of [phone, laptop]) {
    await page.evaluate(() => {
      navigator.mediaDevices.getUserMedia = () =>
        Promise.reject(new DOMException("No", "NotAllowedError"));
    });
    await page.getByRole("button", { name: "Receive", exact: true }).click();
    await expect(page.getByText("may not use the camera")).toBeVisible();
    await expect(page.getByLabel("Paste its link")).toBeVisible();
  }
  const app = (device: Device) => device.page.getByText("camera app");
  await expect(app(phone)).toBeVisible();
  await expect(app(laptop)).toHaveCount(0);
});

const SILENT = "doesn’t answer";

/** Stops the page as phones do when it is out of sight. Returns how it goes on. */
async function stopPage({ page }: Device): Promise<() => void> {
  const session = await page.context().browser()?.newBrowserCDPSession();
  const { processInfo = [] } = (await session?.send("SystemInfo.getProcessInfo")) ?? {};
  await session?.detach();
  const pages = processInfo.filter(({ type }) => type === "renderer").map(({ id }) => id);
  const tell = (signal: NodeJS.Signals) => {
    for (const id of pages) process.kill(id, signal);
  };
  tell("SIGSTOP");
  return () => tell("SIGCONT");
}

/** Both cameras, after the first code shows by itself. */
async function connectAgain(from: Device, to: Device, file: string): Promise<void> {
  await expect(from.page.getByRole("heading", { name: FIRST })).toBeVisible();
  await to.page.getByRole("button", { name: "Receive", exact: true }).click();
  await look(to, from);
  await expect(to.page.getByRole("heading", { name: SECOND })).toBeVisible();
  await expect(from.page.getByLabel("What the camera sees")).toBeVisible();
  await look(from, to);
  await isOffered(from, to, file);
}

async function arrives(from: Device, to: Device, name: string): Promise<void> {
  await to.accept(name);
  await expect(from.transfer(name)).toContainText("Everything arrived");
}

test.describe("files, then a folder, then files again", () => {
  test.use({ connectionLossExpected: true });
  test.beforeEach(({ browserName: _ }, { project }) => {
    test.skip(project.name !== "chromium", "Only Chromium tells its processes.");
  });

  const make = async (scratch: string) => {
    const [one, three] = [
      await makeFile(scratch, "one.jpg", 300_000),
      await makeFile(scratch, "three.jpg", 300_000),
    ];
    const album = `${scratch}/Album`;
    await makeFiles(album, { "a.jpg": 200_000, "b.jpg": 200_000, "more/c.jpg": 1000 });
    return { one, album, three };
  };

  test("while the sender is stopped behind the folder picker", async ({
    phone,
    laptop,
    scratch,
  }) => {
    test.slow();
    const { one, album, three } = await make(scratch);
    await connect(phone, laptop, one);
    await arrives(phone, laptop, "one.jpg");
    const chooser = await phone.openChooser("Choose folder");
    const goOn = await stopPage(phone);
    await laptop.page.waitForTimeout(40_000);
    goOn();
    await chooser.setFiles(album);
    await connectAgain(phone, laptop, album);
    await arrives(phone, laptop, "Album");
    await (await phone.openChooser()).setFiles(three);
    await arrives(phone, laptop, "three.jpg");
  });

  test("while the receiver is stopped", async ({ phone, laptop, scratch }) => {
    test.slow();
    const { one, album, three } = await make(scratch);
    await connect(laptop, phone, one);
    await arrives(laptop, phone, "one.jpg");
    const goOn = await stopPage(phone);
    await (await laptop.openChooser("Choose folder")).setFiles(album);
    const { page } = laptop;
    await expect(page.getByRole("dialog").getByText(SILENT)).toBeVisible({ timeout: 9000 });
    await expect(page.getByText(`To ${phone.name}`, { exact: true })).toHaveCount(0);
    // Without the window the files are still there.
    await laptop.closeDialog();
    await expect(laptop.transfer("Album")).toContainText(SILENT);
    goOn();
    // Connected for other files, the device gets these too.
    await (await laptop.openChooser()).setFiles(three);
    await connectAgain(laptop, phone, three);
    await expect(page.getByText(SILENT)).toHaveCount(0);
    await arrives(laptop, phone, "Album");
    await arrives(laptop, phone, "three.jpg");
  });

  test("while the receiver is only busy for 4 seconds", async ({ phone, laptop, scratch }) => {
    test.slow();
    const { one, album } = await make(scratch);
    await connect(laptop, phone, one);
    await arrives(laptop, phone, "one.jpg");
    const goOn = await stopPage(phone);
    const free = laptop.page.waitForTimeout(4000).then(goOn);
    await (await laptop.openChooser("Choose folder")).setFiles(album);
    await expect(laptop.transfer("Album")).toContainText(`Waiting for ${phone.name} to answer`);
    await free;
    await arrives(laptop, phone, "Album");
    await expect(laptop.page.getByRole("dialog")).toHaveCount(0);
  });

  test("while the receiver, connected from two tabs, is stopped", async ({
    phone,
    laptop,
    scratch,
  }) => {
    test.slow();
    const { one, album, three } = await make(scratch);
    await connect(laptop, phone, one);
    await arrives(laptop, phone, "one.jpg");
    const { page } = laptop;
    await page.getByRole("button", { name: "Someone else" }).click();
    await (await laptop.openChooser()).setFiles(three);
    await page.getByRole("button", { name: "Another device" }).click();
    // Without what the first tab left there, the second one is a device of its own.
    await phone.page.evaluate(() => localStorage.removeItem("bumblebee.secrets"));
    const tab = await phone.page.context().newPage();
    await tab.goto(await codeLink(page));
    await receiveButton(tab).click();
    await finishWith(laptop, tab);
    await expect(tab.getByRole("listitem", { name: "three.jpg" })).toContainText("wants to send");
    await laptop.transfer("three.jpg").getByRole("button", { name: "Cancel" }).click();
    await laptop.page.getByRole("button", { name: "Stop sending?" }).click();
    const goOn = await stopPage(phone);
    // Behind the picker the page was out of sight, and looks who is there when it comes back.
    const chooser = await laptop.openChooser("Choose folder");
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await chooser.setFiles(album);
    await expect(page.getByRole("heading", { name: "Who gets it?" })).toBeVisible();
    await expect(page.getByRole("heading", { name: FIRST })).toBeVisible({ timeout: 9000 });
    await expect(page.getByRole("dialog").getByText("not connected any more")).toBeVisible();
    goOn();
    await connectAgain(laptop, phone, album);
    await arrives(laptop, phone, "Album");
  });

  test("while the receiver is stopped and the person chooses more", async ({
    phone,
    laptop,
    scratch,
  }) => {
    test.slow();
    const { one, album, three } = await make(scratch);
    await connect(laptop, phone, one);
    await arrives(laptop, phone, "one.jpg");
    const goOn = await stopPage(phone);
    await (await laptop.openChooser("Choose folder")).setFiles(album);
    const chooser = await laptop.openChooser();
    // The code opens behind the file picker.
    await expect(laptop.page.getByRole("dialog").getByText(SILENT)).toBeVisible({ timeout: 9000 });
    await chooser.setFiles(three);
    goOn();
    await connectAgain(laptop, phone, three);
    await arrives(laptop, phone, "three.jpg");
    await arrives(laptop, phone, "Album");
  });

  test("while the receiver is stopped, which then scans with the camera app", async ({
    phone,
    laptop,
    scratch,
  }) => {
    test.slow();
    const { one, album, three } = await make(scratch);
    await connect(laptop, phone, one);
    await arrives(laptop, phone, "one.jpg");
    const goOn = await stopPage(phone);
    await (await laptop.openChooser("Choose folder")).setFiles(album);
    const chooser = await laptop.openChooser();
    await expect(laptop.page.getByRole("dialog").getByText(SILENT)).toBeVisible({ timeout: 6000 });
    await chooser.setFiles(three);
    goOn();
    const tab = await phone.page.context().newPage();
    await tab.goto(await codeLink(laptop.page));
    await receiveButton(tab).click();
    await finishWith(laptop, tab);
    for (const name of ["three.jpg", "Album"])
      await expect(tab.getByRole("listitem", { name })).toContainText("wants to send");
    await expect(laptop.page.getByText(SILENT)).toHaveCount(0);
  });

  test("the same folder chosen again is offered once", async ({ phone, laptop, scratch }) => {
    test.slow();
    const { one, album } = await make(scratch);
    await connect(laptop, phone, one);
    await arrives(laptop, phone, "one.jpg");
    const goOn = await stopPage(phone);
    await (await laptop.openChooser("Choose folder")).setFiles(album);
    const chooser = await laptop.openChooser("Choose folder");
    await expect(laptop.page.getByRole("dialog").getByText(SILENT)).toBeVisible({ timeout: 9000 });
    await chooser.setFiles(album);
    goOn();
    await connectAgain(laptop, phone, album);
    await arrives(laptop, phone, "Album");
    await expect(phone.transfer("Album")).toHaveCount(1);
    await expect(laptop.transfer("Album")).toHaveCount(1);
  });

  test("never to another device that only has the same name", async ({
    phone,
    laptop,
    newDevice,
    baseURL,
    scratch,
  }) => {
    test.slow();
    const { one, three } = await make(scratch);
    const twin = await prepare(await newDevice("computer", LAPTOP), baseURL ?? "");
    await phone.stallDirectAfter(1);
    await connect(phone, laptop, one);
    await laptop.transfer("one.jpg").getByRole("button", { name: "Accept", exact: true }).click();
    await expect(phone.transfer("one.jpg")).toContainText("Sending");
    const goOn = await stopPage(laptop);
    await (await phone.openChooser()).setFiles(three);
    await expect(
      phone.transfer("three.jpg").getByRole("button", { name: "Connect again" }),
    ).toBeVisible({ timeout: 60_000 });
    goOn();
    if (await phone.page.getByRole("dialog").isVisible()) await phone.closeDialog();
    await phone.page.getByRole("alert").getByRole("button", { name: "Connect again" }).click();
    await openInWindow(twin, phone);
    await finishWith(phone, twin.page);
    await expect(phone.page.getByRole("dialog")).toHaveCount(0);
    await phone.page.waitForTimeout(3000);
    await expect(twin.transfer("three.jpg")).toHaveCount(0);
    // Now the person can choose it.
    const kept = phone.transfer("three.jpg");
    const marked = await markedName(twin);
    await expect(kept).toContainText(`A device named ${marked} is connected now.`);
    await kept.getByRole("button", { name: `Send to ${marked}` }).click();
    await expect(twin.transfer("three.jpg")).toContainText("wants to send you");
  });
});

test("an offer that nobody answers says what to do, and can go over a new code", async ({
  phone,
  laptop,
  scratch,
}) => {
  test.slow();
  const film = await makeFile(scratch, "film.mp4", 1000);
  await connect(phone, laptop, film);
  const card = phone.transfer("film.mp4");
  await expect(card).toContainText(`Does ${laptop.name} show no question?`, { timeout: 25_000 });
  await card.getByRole("button", { name: "Connect again" }).click();
  await expect(phone.page.getByRole("heading", { name: FIRST })).toBeVisible();
  await openInWindow(laptop, phone);
  await finishWith(phone, laptop.page);
  // The earlier offer is gone by then, on both.
  await expect(phone.page.getByRole("dialog")).toHaveCount(0);
  await expect(card).toContainText("Waiting for");
  await expect(card).toHaveCount(1);
  await arrives(phone, laptop, "film.mp4");
});

test("devices connect again and again, however people come back", async ({
  phone,
  laptop,
  scratch,
}) => {
  test.slow();
  const ways = {
    "nobody left": async () => {},
    "the receiver reloaded": () => laptop.page.reload(),
    "the sender reloaded": () => phone.page.reload(),
    "both reloaded": () => Promise.all([phone.page.reload(), laptop.page.reload()]),
    "the receiver reloaded again": () => laptop.page.reload(),
  };
  await connect(phone, laptop, await makeFile(scratch, "0.jpg", 100_000));
  await arrives(phone, laptop, "0.jpg");
  for (const [i, [way, comeBack]] of Object.entries(ways).entries()) {
    await test.step(way, async () => {
      await comeBack();
      const name = `${i + 1}.jpg`;
      const file = await makeFile(scratch, name, 100_000);
      if (way === "nobody left") await (await phone.openChooser()).setFiles(file);
      else {
        await expect(phone.page.getByText(`To ${laptop.name}`, { exact: true })).toHaveCount(0);
        await connect(phone, laptop, file);
      }
      await arrives(phone, laptop, name);
    });
  }
});
