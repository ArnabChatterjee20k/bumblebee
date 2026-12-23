import type { CDPSession, Locator, Page } from "@playwright/test";
import { expect } from "@playwright/test";

/** The browser of one person, and what they do with it. */
export class Device {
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
    await expect(this.page.getByRole("heading", { name: "Send to" })).toBeVisible();
  }

  async sendTo(target: string, route?: "Through a computer" | "Directly"): Promise<void> {
    await this.page.getByRole("radio", { name: target, exact: true }).check();
    // A device that just arrived may be known in one way only, so wait for the choice.
    if (route) await this.page.getByRole("radio", { name: route }).check();
  }

  async chooseFiles(files: string | string[], button = "Choose files"): Promise<void> {
    const choosing = this.page.waitForEvent("filechooser");
    await this.page.getByRole("button", { name: button, exact: true }).click();
    await (await choosing).setFiles(files);
  }

  chooseFolder(folder: string, button = "Choose folder"): Promise<void> {
    return this.chooseFiles(folder, button);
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
  accept(label: string): Promise<{ name: string; path: string }> {
    return this.download(this.transfer(label).getByRole("button", { name: "Accept", exact: true }));
  }

  /** Bytes put on direct connections since the page was opened. */
  sentDirectly(): Promise<number> {
    return this.page.evaluate(() => window.sentDirectly);
  }

  /** Taps something that makes the browser download, and gives name and place of the file. */
  async download(tap: Locator): Promise<{ name: string; path: string }> {
    const downloading = this.page.waitForEvent("download", { timeout: 40_000 });
    await tap.click();
    const download = await downloading;
    return { name: download.suggestedFilename(), path: await download.path() };
  }

  async openSettings(): Promise<Locator> {
    await this.page.getByRole("button", { name: "Settings" }).click();
    return this.page.getByRole("dialog", { name: "Settings" });
  }

  async closeDialog(): Promise<void> {
    await this.page.getByRole("button", { name: "Close" }).click();
    await expect(this.page.getByRole("dialog")).toHaveCount(0);
  }

  /** What this page sends directly stands still after this many bytes. */
  async stallDirectAfter(bytes: number): Promise<void> {
    await this.page.evaluate((limit) => {
      window.directLimit = limit;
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
