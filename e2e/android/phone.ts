import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { type Browser, chromium, expect } from "@playwright/test";
import { Device } from "../support/device";
import { watchPage } from "../support/page-checks";

const CHROME = "com.android.chrome";
const run = promisify(execFile);

/** Something on the screen, of any app. */
interface Item {
  text: string;
  about: string;
  id: string;
  app: string;
  x: number;
  y: number;
}

/** An Android phone with Chrome, used through `adb`. */
export class AndroidPhone {
  readonly problems: string[] = [];
  private browser: Browser | null = null;
  private current: Device | null = null;

  async adb(...args: string[]): Promise<string> {
    const { stdout } = await run("adb", args, { maxBuffer: 64 * 1024 * 1024 });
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
  async openChrome(name: string): Promise<Device> {
    await this.shell(`am force-stop ${CHROME} && pm clear ${CHROME}`);
    await this.shell(`pm grant ${CHROME} android.permission.POST_NOTIFICATIONS`);
    await this.shell(`am set-debug-app --persistent ${CHROME}`);
    await this.shell(
      "echo '_ --disable-fre --no-default-browser-check --no-first-run' > /data/local/tmp/chrome-command-line",
    );
    await this.shell(`am start -a android.intent.action.VIEW -d about:blank ${CHROME}`);
    const page = await this.connect();
    await watchPage(page, true, this.problems);
    this.current = new Device(page, name);
    return this.current;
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
        id: value("resource-id"),
        app: value("package"),
        x: Math.round((left + right) / 2),
        y: Math.round((top + bottom) / 2),
      };
    });
  }

  async describeScreen(title: string): Promise<void> {
    const items = await this.screen();
    console.log(
      `--- ${title}\n${items
        .filter(({ text, about, id }) => text || about || id)
        .map((i) => `${i.app} | ${i.id} | ${i.text} | ${i.about} | ${i.x},${i.y}`)
        .join("\n")}`,
    );
  }

  async screenshot(folder: string, name: string): Promise<void> {
    const { stdout } = await run("adb", ["exec-out", "screencap", "-p"], {
      encoding: "buffer",
      maxBuffer: 64 * 1024 * 1024,
    });
    await writeFile(join(folder, `${name}.png`), stdout);
  }
}
