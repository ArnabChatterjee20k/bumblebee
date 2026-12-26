import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { type Browser, chromium, expect } from "@playwright/test";
import { Device } from "../support/device";
import { hashFile } from "../support/files";
import { watchPage } from "../support/page-checks";

const CHROME = "com.android.chrome";
const FILES = "com.google.android.documentsui";
const run = promisify(execFile);
export const wait = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** Something on the screen, of any app. */
interface Item {
  text: string;
  about: string;
  x: number;
  y: number;
}

/** An emulated Android phone with Chrome, used through `adb`. */
export class AndroidPhone {
  readonly problems: string[] = [];
  private browser: Browser | null = null;
  private current: Device | null = null;

  private constructor(private readonly serial: string) {}

  /** The running emulator, also when somebody's own phone is plugged in. */
  static async find(): Promise<AndroidPhone> {
    const { stdout } = await run("adb", ["devices"]);
    const serial = /^(emulator-\d+)\tdevice$/m.exec(stdout.replaceAll("\r", ""))?.[1];
    if (!serial) throw new Error("No Android emulator is running.");
    return new AndroidPhone(serial);
  }

  async adb(...args: string[]): Promise<string> {
    const { stdout } = await run("adb", ["-s", this.serial, ...args], {
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout.trim();
  }

  /** Runs one line in the phone's shell. */
  shell(line: string): Promise<string> {
    return this.adb("shell", line);
  }

  /** The page in Chrome. */
  get device(): Device {
    if (!this.current) throw new Error("Chrome is not open");
    return this.current;
  }

  /** Chrome as after installing, but without its welcome screens. */
  async openChrome(name: string, flags = ""): Promise<Device> {
    // The file picker remembers the last place.
    for (const app of [CHROME, FILES]) await this.shell(`am force-stop ${app} && pm clear ${app}`);
    await this.shell(`pm grant ${CHROME} android.permission.POST_NOTIFICATIONS`);
    await this.shell(`am set-debug-app --persistent ${CHROME}`);
    await this.shell(
      `echo '_ --disable-fre --no-default-browser-check --no-first-run ${flags}' > /data/local/tmp/chrome-command-line`,
    );
    await this.shell(`am start -a android.intent.action.VIEW -d about:blank ${CHROME}`);
    const page = await this.connect();
    this.current = new Device(page, name);
    return this.current;
  }

  /** Enters name and PIN, and confirms on the keyboard, which covers half of the page. */
  async pair(address: string, pin: string): Promise<void> {
    const { page, name } = this.device;
    await page.goto(address);
    await page.getByLabel("This device’s name").fill(name);
    await page.getByLabel("PIN").fill(pin);
    await page.getByLabel("PIN").press("Enter");
    await this.device.isReady();
  }

  /** Without Playwright's defaults, which make a page believe that it is always visible. */
  private async connect() {
    const port = await this.adb("forward", "tcp:0", "localabstract:chrome_devtools_remote");
    await expect(async () => {
      this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, {
        noDefaults: true,
        timeout: 10_000,
      });
    }).toPass({ timeout: 60_000 });
    const page = this.browser?.contexts()[0]?.pages()[0];
    if (!page) throw new Error("Chrome has no page open");
    // Whoever watched before left with the last connection.
    await watchPage(page, true, this.problems);
    return page;
  }

  async disconnect(): Promise<void> {
    await this.browser?.close();
    this.browser = null;
  }

  async screen(): Promise<Item[]> {
    let xml = "";
    // It refuses while something moves.
    await expect(async () => {
      xml = await this.adb("exec-out", "uiautomator dump /dev/tty");
      expect(xml).toContain("<node");
    }).toPass({ timeout: 30_000 });
    return Array.from(xml.matchAll(/<node [^>]*>/g), ([node]) => {
      const value = (name: string) => new RegExp(` ${name}="([^"]*)"`).exec(node)?.[1] ?? "";
      const [left = 0, top = 0, right = 0, bottom = 0] = (value("bounds").match(/\d+/g) ?? []).map(
        Number,
      );
      return {
        text: value("text"),
        about: value("content-desc"),
        x: Math.round((left + right) / 2),
        y: Math.round((top + bottom) / 2),
      };
    });
  }

  pageText(): Promise<string> {
    return this.device.page.locator("body").innerText({ timeout: 5000 });
  }

  /** What can be read on the screen, line by line. */
  async readScreen(): Promise<string> {
    const lines = (await this.screen()).map(({ text, about }) => text || about);
    return lines.filter(Boolean).join("\n");
  }

  /** Waits for something with one of these texts and taps it. */
  async tap(...texts: string[]): Promise<void> {
    const { x, y } = await this.find(...texts);
    await this.shell(`input tap ${x} ${y}`);
  }

  async holdDown(text: string): Promise<void> {
    const { x, y } = await this.find(text);
    await this.shell(`input swipe ${x} ${y} ${x} ${y} 1000`);
  }

  /** Waits for something with one of these texts. */
  async find(...texts: string[]): Promise<Item> {
    const wanted = texts.map((text) => text.toLowerCase());
    let found: Item | undefined;
    await expect(async () => {
      found = (await this.screen()).find((item) =>
        [item.text, item.about].some((text) => text && wanted.includes(text.toLowerCase())),
      );
      expect(found, `“${texts.join("” or “")}” on the screen`).toBeDefined();
    }).toPass({ timeout: 30_000 });
    return found as Item;
  }

  /** Taps “Choose files” and picks these from the phone's Downloads. */
  async chooseFiles(names: string[]): Promise<void> {
    await this.device.beforeChoosing();
    await this.device.page.getByRole("button", { name: "Choose files", exact: true }).click();
    // Chrome asks for the camera first, because one could also take a photo now (#152).
    // The question slides in, and a tap can come too early.
    await this.find("Don’t allow");
    await expect(async () => {
      const no = (await this.screen()).find(({ text }) => text === "Don’t allow");
      if (!no) return;
      await this.shell(`input tap ${no.x} ${no.y}`);
      await wait(1000);
      expect(await this.readScreen()).not.toContain("Don’t allow");
    }).toPass({ timeout: 90_000 });
    const [first = "", ...others] = names;
    // The list of places slides in, and a tap can come too early.
    await expect(async () => {
      await this.tap("Show roots");
      await this.tap("Downloads");
      await wait(1000);
      expect(await this.readScreen()).toContain(first);
    }).toPass({ timeout: 90_000 });
    await this.holdDown(first);
    for (const name of others) await this.tap(name);
    await this.tap("Select", "Open");
    await this.device.finishChoosing();
  }

  /** Taps “Choose folder” and picks a folder in the phone's Pictures. */
  async chooseFolder(name: string): Promise<void> {
    await this.device.beforeChoosing();
    await this.device.page.getByRole("button", { name: "Choose folder", exact: true }).click();
    await this.tap("Pictures");
    await this.tap(name);
    await this.tap("Use this folder");
    await this.tap("Allow");
    // Chrome asks once more: “Upload 4 files to this site?”
    await this.tap("Upload");
    await this.device.finishChoosing();
  }

  /** Opens Android's window for folders, ends the page behind it as when memory is short, and comes back. */
  async losePageWhileChoosing(): Promise<void> {
    const { name, page } = this.device;
    await page.getByRole("button", { name: "Choose folder", exact: true }).click();
    await this.find("Pictures");
    await this.disconnect();
    const processes = await this.shell("ps -A -o PID,NAME");
    const pages = [...processes.matchAll(/(\d+) com\.android\.chrome:sandboxed\S*/g)];
    expect(pages, `the page among\n${processes}`).not.toEqual([]);
    // One may be gone already.
    for (const [, id] of pages) await this.shell(`su 0 kill -9 ${id} || true`);
    await wait(1000);
    await this.shell("input keyevent KEYCODE_BACK");
    await wait(2000);
    // Chrome loads the page again by itself, or offers it.
    const reload = (await this.screen()).find(({ text }) => /^reload$/i.test(text));
    console.log(`After the end of the page: ${reload ? "Chrome offers Reload" : "no question"}`);
    if (reload) await this.shell(`input tap ${reload.x} ${reload.y}`);
    this.current = new Device(await this.connect(), name);
  }

  /** SHA-256 of a file on the phone, once it is there under its own name. */
  async hashDownload(name: string, timeout = 60_000): Promise<string> {
    let hash = "";
    await expect(async () => {
      hash = (await this.shell(`sha256sum '/sdcard/Download/${name}'`)).split(" ")[0] ?? "";
    }).toPass({ timeout });
    return hash;
  }

  /** Copies a download into a new folder on this computer, and checks the copy. */
  async pullDownload(name: string, scratch: string): Promise<string> {
    const hash = await this.hashDownload(name);
    const folder = await mkdtemp(join(scratch, "pulled-"));
    await this.adb("pull", `/sdcard/Download/${name}`, folder);
    expect(await hashFile(join(folder, name))).toBe(hash);
    return join(folder, name);
  }

  /**
   * Leaves the page as a person does, and comes back. Nothing is connected to Chrome meanwhile,
   * because that alone could keep the page awake.
   */
  async away(how: "screen off" | "another app", meanwhile: () => Promise<void>): Promise<void> {
    const { name, page } = this.device;
    await page.evaluate(() => {
      document.addEventListener("visibilitychange", () => {
        document.documentElement.dataset.wasHidden = "yes";
      });
    });
    await this.disconnect();
    if (how === "screen off") {
      await this.shell("input keyevent KEYCODE_SLEEP");
      await expect
        .poll(() => this.shell("dumpsys power | grep mWakefulness="))
        .toMatch(/Asleep|Dozing/);
    } else {
      await this.shell("am start -a android.settings.SETTINGS");
    }
    await meanwhile();
    if (how === "screen off") {
      await this.wake();
    } else {
      await this.shell(
        `am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${CHROME}`,
      );
    }
    const back = await this.connect();
    this.current = new Device(back, name);
    await expect(this.current.page.locator("html")).toHaveAttribute("data-was-hidden", "yes");
  }

  async wake(): Promise<void> {
    await this.shell("input keyevent KEYCODE_WAKEUP && wm dismiss-keyguard");
  }

  async screenshot(folder: string, name: string): Promise<void> {
    const { stdout } = await run("adb", ["-s", this.serial, "exec-out", "screencap", "-p"], {
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
    });
    await writeFile(join(folder, `${name}.png`), stdout);
  }
}
