import type { CDPSession, FileChooser, Locator, Page } from "@playwright/test";
import { expect } from "@playwright/test";

type Route = "Through a computer" | "Directly";

/** What the computer in the tests is called. */
export const COMPUTER = "office-pc";

/** The browser of one person, and what they do with it. */
export class Device {
  private to: { target: string; route?: Route } = { target: COMPUTER };
  private network: Promise<CDPSession> | null = null;

  constructor(
    readonly page: Page,
    readonly name: string,
  ) {}

  /** Enters name and PIN, as on a phone where the address was typed in. */
  async pair(address: string, pin: string): Promise<void> {
    await this.page.goto(address);
    await this.page.getByLabel("This device’s name").fill(this.name);
    await this.page.getByLabel("PIN").fill(pin);
    await this.page.getByRole("button", { name: "Connect" }).click();
    await this.isReady();
  }

  async isReady(): Promise<void> {
    await expect(this.page.getByRole("heading", { name: "Send", exact: true })).toBeVisible();
  }

  /** Who gets the files that are chosen or dropped from now on. */
  sendTo(target: string, route?: Route): void {
    this.to = { target, route };
  }

  /** The files are chosen, and the page asks who gets them. */
  async chooseRecipient({ target, route } = this.to): Promise<void> {
    const dialog = this.sendDialog;
    // A device that just arrived may be known in one way only, so wait for the choice.
    const isHere = dialog.getByRole("button", { name: "Show the devices that are here" });
    const other = dialog.getByRole("button", { name: "Another device" });
    // Right after the page was opened it may not know yet who else is there.
    await expect(other.or(isHere)).toBeVisible();
    if (await isHere.isVisible()) await isHere.click();
    if (route) await dialog.getByRole("radio", { name: route }).check();
    await dialog.getByRole("button", { name: target, exact: true }).click();
    await expect(dialog).toHaveCount(0);
  }

  /** Opens the browser's own window and leaves it open. */
  async openChooser(button = "Choose files"): Promise<FileChooser> {
    const choosing = this.page.waitForEvent("filechooser");
    await this.page.getByRole("button", { name: button, exact: true }).click();
    return choosing;
  }

  /** Closes the page but keeps the device, as when a phone is locked. */
  async leave(): Promise<void> {
    await this.page.goto("about:blank");
  }

  /** Drops files and folders on the page, as from a file manager. */
  async drop(paths: string[]): Promise<void> {
    await this.beforeChoosing();
    await this.dropOnly(paths);
    await this.finishChoosing();
  }

  /** Drops them, and stops where the page asks something. */
  async dropOnly(paths: string[]): Promise<void> {
    const session = await this.page.context().newCDPSession(this.page);
    const data = { items: [], files: paths, dragOperationsMask: 1 };
    for (const type of ["dragEnter", "dragOver", "drop"] as const) {
      await session.send("Input.dispatchDragEvent", { type, x: 100, y: 100, data });
    }
    await session.detach();
  }

  private get sendDialog(): Locator {
    return this.page.getByRole("dialog", { name: "Send" });
  }

  /** When somebody is named already, asks for the list instead. */
  private async wantsList(): Promise<void> {
    const other = this.page.getByRole("button", { name: "Someone else" });
    // It goes away by itself when another device connects.
    if (await other.isVisible()) await other.click({ timeout: 1000 }).catch(() => {});
  }

  /** Notes whether somebody is named when the person begins to choose, for `finishChoosing`. */
  async beforeChoosing(): Promise<void> {
    await this.page.evaluate(() => {
      window.wasNamed = undefined;
      const note = () => {
        const buttons = [...document.querySelectorAll(".recipient button")];
        window.wasNamed ??= buttons.some(({ textContent }) => textContent === "Someone else");
      };
      for (const type of ["click", "drop"]) {
        addEventListener(type, note, { capture: true, once: true });
      }
    });
  }

  /** The page asks who gets the files, or sends them to the only one, whom it named before. */
  async finishChoosing(): Promise<void> {
    const isNamed = await this.page.evaluate(() => window.wasNamed);
    // It still asks when that one has left since.
    if (isNamed) await this.page.waitForTimeout(300);
    else await expect(this.sendDialog).toBeVisible();
    if (await this.sendDialog.isVisible()) await this.chooseRecipient();
  }

  private async choose(files: string | string[], button?: string): Promise<void> {
    if (this.to.route || this.to.target !== COMPUTER) await this.wantsList();
    await this.beforeChoosing();
    await (await this.openChooser(button)).setFiles(files);
    await this.finishChoosing();
  }

  /** Chooses files, and stops where the page asks who gets them. */
  async askWho(files: string | string[]): Promise<Locator> {
    await this.wantsList();
    await (await this.openChooser()).setFiles(files);
    const dialog = this.sendDialog;
    await expect(dialog.getByRole("heading", { name: "Who gets it?" })).toBeVisible();
    return dialog;
  }

  /** Chooses files with the button, and then who gets them. */
  async chooseFiles(files: string | string[]): Promise<void> {
    await this.choose(files);
  }

  async chooseFolder(folder: string): Promise<void> {
    await this.choose(folder, "Choose folder");
  }

  /** With a button of a transfer, which knows who gets them. */
  async chooseAgain(files: string | string[], button: string): Promise<void> {
    await (await this.openChooser(button)).setFiles(files);
  }

  /** The entry of one transfer in the list. */
  transfer(label: string): Locator {
    return this.page.getByRole("listitem", { name: label, exact: true });
  }

  async progress(label: string): Promise<number> {
    const bar = this.transfer(label).getByRole("progressbar");
    return Number(await bar.getAttribute("aria-valuenow"));
  }

  /** Says yes to files another device wants to send directly. */
  accept(label: string, timeout?: number): Promise<{ name: string; path: string }> {
    const accept = this.transfer(label).getByRole("button", { name: "Accept", exact: true });
    return this.download(accept, timeout);
  }

  /** Bytes put on direct connections since the page was opened. */
  sentDirectly(): Promise<number> {
    return this.page.evaluate(() => window.sentDirectly);
  }

  sentSinceConnected(): Promise<number> {
    return this.page.evaluate(() => window.sentSinceConnected);
  }

  /** Taps something that makes the browser download, and gives name and place of the file. */
  async download(tap: Locator, timeout = 90_000): Promise<{ name: string; path: string }> {
    const downloading = this.page.waitForEvent("download", { timeout });
    await tap.click();
    const download = await downloading;
    return { name: download.suggestedFilename(), path: await download.path() };
  }

  /** Touches the same place twice, as people do when a button seems slow. */
  async doubleTap(button: Locator): Promise<void> {
    await button.click({ trial: true }); // it is there, and stands still
    const box = await button.boundingBox();
    if (!box) throw new Error("There is nothing to tap.");
    // Near the left end, where a shorter or longer button is as well.
    const [x, y] = [box.x + 20, box.y + box.height / 2];
    await this.page.touchscreen.tap(x, y);
    await this.page.waitForTimeout(150);
    await this.page.touchscreen.tap(x, y);
  }

  async openSettings(): Promise<Locator> {
    await this.page.getByRole("button", { name: "Settings" }).click();
    return this.page.getByRole("dialog", { name: "Settings" });
  }

  /** On the computer: disconnects the only other device. */
  async forgetOther(): Promise<void> {
    const row = (await this.openSettings()).getByRole("listitem");
    await row.getByRole("button", { name: "Forget" }).click();
    await row.getByRole("button", { name: "Forget it?" }).click();
    await expect(row).toHaveCount(0);
    await this.closeDialog();
  }

  async closeDialog(): Promise<void> {
    await this.page.getByRole("button", { name: "Close" }).click();
    await expect(this.page.getByRole("dialog")).toHaveCount(0);
    // It goes back in the history, which would stop a page that is opened right after it.
    await this.page.waitForFunction(() => !history.state?.window);
  }

  /** What this page sends directly stands still after this many more bytes. */
  async stallDirectAfter(bytes: number): Promise<void> {
    await this.page.evaluate((more) => {
      window.letDirectGoOn();
      window.directLimit = window.sentDirectly + more;
    }, bytes);
  }

  async letDirectGoOn(): Promise<void> {
    await this.page.evaluate(() => window.letDirectGoOn());
  }

  /**
   * Slow enough to do something in the middle of a transfer. Direct connections only follow this
   * and what comes after it when it was called before they were opened.
   */
  slowDown(bytesPerSecond: number): Promise<void> {
    return this.setNetwork(false, bytesPerSecond);
  }

  goOffline(): Promise<void> {
    return this.setNetwork(true, -1);
  }

  /** Back online and at full speed. */
  goOnline(): Promise<void> {
    return this.setNetwork(false, -1);
  }

  private async setNetwork(offline: boolean, bytesPerSecond: number): Promise<void> {
    this.network ??= this.page.context().newCDPSession(this.page);
    const session = await this.network;
    await session.send("Network.enable");
    await session.send("Network.emulateNetworkConditions", {
      offline,
      latency: 0,
      downloadThroughput: bytesPerSecond,
      uploadThroughput: bytesPerSecond,
      // Direct connections don't care about "offline", but lose every packet.
      packetLoss: offline ? 100 : 0,
      // Few may wait, or the rest of a file would still come out of this queue after a cut.
      packetQueueLength: 50,
    });
  }
}

/** Counts the pieces the computer has confirmed. */
export function countStored(device: Device): () => number {
  let stored = 0;
  device.page.on("response", (response) => {
    if (response.url().endsWith("/chunks") && response.status() === 204) stored++;
  });
  return () => stored;
}
