import { spawn } from "node:child_process";
import { expect } from "@playwright/test";
import { test } from "../support/test";
import { AndroidPhone, wait } from "./phone";

const began = Date.now();
const say = (title: string, text: string) =>
  console.log(`=== ${((Date.now() - began) / 1000).toFixed(0)} ${title}: ${text}`);

/** `new`: with the fix. `old`: main. */
const PORTS = { new: 7899, old: 7898 };

test("two phones over a hotspot", async ({ scratch: _ }) => {
  test.setTimeout(1_200_000);
  const servers = Object.entries(PORTS).map(([kind, port]) =>
    spawn("node", ["support/pages-server.mjs"], {
      env: { ...process.env, PORT: String(port), PAGES: kind === "old" ? "dist-pages-old" : "dist-pages" },
      stdio: "ignore",
    }),
  );
  const host = AndroidPhone.of("emulator-5554");
  const guest = AndroidPhone.of("emulator-5556");
  const both = { host, guest };
  const shell = async (name: keyof typeof both, line: string) => {
    const text = await both[name].shell(`${line} 2>&1`).catch((error) => String(error).slice(0, 800));
    say(`${name} ${line}`, text);
    return text;
  };
  const address = async (name: keyof typeof both) =>
    /inet (\S+)\//.exec(await both[name].shell("ip -4 -o addr show wlan0"))?.[1] ?? "";
  const hotspotOn = async () => {
    await host.shell("su 0 cmd wifi start-softap bee-hotspot open");
    await expect.poll(() => address("host"), { timeout: 20_000 }).not.toBe("");
    await expect(async () => {
      await guest.shell("su 0 cmd wifi connect-network bee-hotspot open");
      await wait(4000);
      const [one, two] = [await address("host"), await address("guest")];
      expect(two.split(".").slice(0, 3)).toEqual(one.split(".").slice(0, 3));
    }).toPass({ timeout: 90_000 });
    say("hotspot", `host ${await address("host")}, guest ${await address("guest")}`);
  };
  const hotspotOff = async () => {
    await host.shell("su 0 cmd wifi stop-softap").catch(() => {});
    await wait(3000);
  };
  const openPage = async (phone: AndroidPhone, version: keyof typeof PORTS, camera: boolean, near: boolean) => {
    const device = await phone.openChrome(phone === host ? "Host" : "Guest");
    const port = PORTS[version];
    await phone.adb("reverse", `tcp:${port}`, `tcp:${port}`);
    await phone.shell("pm grant com.android.chrome android.permission.CAMERA");
    const origin = `http://localhost:${port}`;
    const { page } = device;
    await phone.shell(
      `pm ${near ? "grant" : "revoke"} com.android.chrome android.permission.ACCESS_LOCAL_NETWORK`,
    ).catch((error) => say("permission", String(error).slice(0, 300)));
    if (camera) await page.context().grantPermissions(["camera"], { origin });
    await expect(() => page.goto(`${origin}/bumblebee/`)).toPass();
    if (!camera) {
      await page.evaluate(() => {
        navigator.mediaDevices.getUserMedia = () => Promise.reject(new Error("refused"));
      });
    }
    const state = await page.evaluate(async () =>
      Promise.all(
        ["local-network-access", "local-network"].map(async (name) =>
          navigator.permissions.query({ name: name as PermissionName }).then(
            ({ state }) => `${name} ${state}`,
            () => `${name} unknown`,
          ),
        ),
      ),
    );
    const real = await phone.shell(
      "dumpsys package com.android.chrome | grep -E 'LOCAL_NETWORK|NEARBY' | tr -s ' ' | tr '\\n' ';'",
    );
    say(`${phone === host ? "host" : "guest"} wants near ${near}`, `${state.join(", ")} || ${real}`);
    return page;
  };
  type Page = Awaited<ReturnType<typeof openPage>>;
  const linkOf = async (page: Page) =>
    (await page.locator(".code-link").textContent({ timeout: 25_000 })) ?? "";
  const begin = async (page: Page) => {
    await page.locator("input[type=file]").first().setInputFiles({
      name: "photo.jpg",
      mimeType: "image/jpeg",
      buffer: Buffer.alloc(3_000_000, 7),
    });
    return linkOf(page);
  };
  const connect = async (first: Page, second: Page): Promise<string> => {
    const link = await begin(first);
    await second.evaluate((hash) => {
      location.hash = hash;
    }, new URL(link).hash);
    await second.getByRole("dialog").getByRole("button", { name: "Receive" }).click();
    const answer = await linkOf(second);
    const paste = first.getByText("Without this camera");
    const next = first.getByRole("button", { name: "The other device shows a code" });
    await expect(paste.or(next).first()).toBeVisible();
    if (await next.isVisible()) await next.click({ timeout: 2000 }).catch(() => {});
    const field = first.getByLabel("Paste its link");
    await expect(async () => {
      if (!(await field.isVisible())) await paste.click({ timeout: 1000 });
      await expect(field).toBeVisible({ timeout: 500 });
    }).toPass({ timeout: 20_000 });
    await field.fill(answer);
    await first.getByRole("button", { name: "Connect", exact: true }).click();
    const accept = second.getByRole("button", { name: "Accept", exact: true });
    const isOffered = await accept
      .waitFor({ timeout: 45_000 })
      .then(() => true)
      .catch(() => false);
    if (!isOffered) return "NOT CONNECTED";
    await accept.click();
    const arrived = await second
      .getByText("Arrived")
      .first()
      .waitFor({ timeout: 30_000 })
      .then(() => true)
      .catch(() => false);
    return arrived ? "CONNECTED, FILE ARRIVED" : "CONNECTED, FILE NOT ARRIVED";
  };
  const details = async (page: Page) => {
    const summary = page.getByText("Details for a problem report").first();
    if (!(await summary.isVisible().catch(() => false))) return "(none)";
    await summary.click();
    await wait(2500);
    return (await page.locator(".report").first().textContent()) ?? "";
  };
  const attempt = async (
    title: string,
    one: { version: keyof typeof PORTS; camera: boolean; hostBegins: boolean; late?: boolean; near?: string },
  ) => {
    const near = one.near ?? "hg";
    try {
      await hotspotOff();
      if (!one.late) await hotspotOn();
      const pages = {
        host: await openPage(host, one.version, one.camera, near.includes("h")),
        guest: await openPage(guest, one.version, one.camera, near.includes("g")),
      };
      if (one.late) {
        // The page is used once, as when the first try fails, and then the hotspot is turned on.
        await begin(pages.host);
        await pages.host.keyboard.press("Escape");
        await hotspotOn();
      }
      const order = one.hostBegins ? [pages.host, pages.guest] : [pages.guest, pages.host];
      const [first, second] = order as [Page, Page];
      const result = await connect(first, second);
      say(`RESULT ${title}`, result);
      if (result !== "CONNECTED, FILE ARRIVED" && one.version === "new") {
        say("details of the first", await details(first));
        say("details of the second", await details(second));
      }
    } catch (error) {
      say(`RESULT ${title}`, `TROUBLE ${String(error).slice(0, 900)}`);
    }
    for (const phone of [host, guest]) await phone.disconnect().catch(() => {});
  };

  for (const name of ["host", "guest"] as const) {
    await both[name].shell("settings put system screen_off_timeout 1800000; svc power stayon true");
    await both[name].wake().catch(() => {});
    await shell(name, "dumpsys package com.android.chrome | grep -i 'LOCAL_NETWORK\\|NEARBY' | head");
  }
  await shell("host", "svc wifi disable");
  await wait(4000);
  await hotspotOn();
  await shell("guest", `ping -c 3 -W 2 ${await address("host")}`);
  await shell("host", `ping -c 3 -W 2 ${await address("guest")}`);
  const base = { version: "new", camera: true, hostBegins: true } as const;
  await attempt("nobody near", { ...base, near: "" });
  await attempt("both near", base);
  await attempt("only host near", { ...base, near: "h" });
  await attempt("only guest near", { ...base, near: "g" });
  await attempt("both near, no camera", { ...base, camera: false });
  await attempt("both near, no camera, guest begins", { ...base, camera: false, hostBegins: false });
  await attempt("both near, late, before the fix", { ...base, version: "old", late: true });
  await attempt("both near, late, fixed", { ...base, late: true });
  await attempt("both near, late, before the fix, guest begins", {
    ...base,
    version: "old",
    late: true,
    hostBegins: false,
  });
  await attempt("both near, late, fixed, guest begins", { ...base, late: true, hostBegins: false });
  await attempt("nobody near, again", { ...base, near: "" });
  await hotspotOff();
  for (const server of servers) server.kill();
});
