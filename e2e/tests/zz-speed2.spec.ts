import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { Device } from "../support/device";
import { contentsOf, hashFile, inFolder, makeFile, makeFiles, unzip } from "../support/files";
import { PIN, test } from "../support/test";
test.setTimeout(590_000); test.use({ connectionLossExpected: true });
const MODE = process.env.MODE ?? "";
const memory = (profile: string) => { const all = new Map<number, { parent: number; mb: number; cmd: string }>(); for (const d of readdirSync("/proc").filter((n) => /^\d+$/.test(n))) try { const st = readFileSync(`/proc/${d}/status`, "utf8"); all.set(+d, { parent: +(/PPid:\s+(\d+)/.exec(st)?.[1] ?? 0), mb: +(/RssAnon:\s+(\d+)/.exec(st)?.[1] ?? 0) / 1024, cmd: readFileSync(`/proc/${d}/cmdline`, "utf8") }); } catch {}
  const root = [...all].find(([, p]) => p.cmd.includes(`--user-data-dir=${profile}`) && !p.cmd.includes("--type="))?.[0] ?? 0; const mine = (pid: number): boolean => pid === root || (pid > 1 && mine(all.get(pid)?.parent ?? 0));
  let page = 0; let browser = all.get(root)?.mb ?? 0; for (const [pid, p] of all) if (p.cmd.includes("--type=renderer") && mine(pid)) page = Math.max(page, p.mb); return { page, browser }; };
test("speed", async ({ server, phone, scratch }) => {
  const c = await chromium.launchPersistentContext(join(scratch, "profile")); const page = await c.newPage(); let crashed = false; page.on("crash", () => { crashed = true; });
  const pc = new Device(page, "PC"); await pc.pair(server.address.replace(/\/\/[^:]+/, "//localhost"), PIN); await phone.sendTo("PC", "Directly");
  await page.evaluate(() => Object.assign(window, { showDirectoryPicker: () => navigator.storage.getDirectory() }));
  const make = async (name: string) => { const dir = join(scratch, name);
    if (MODE === "large") return makeFile(scratch, name, 500_000_000);
    const [count, size] = MODE.startsWith("three") ? [40, 17_500_000] : [Number(process.env.COUNT ?? 10_000), 4096];
    await makeFiles(dir, Object.fromEntries(Array.from({ length: count }, (_, i) => [`${i % 20}/f${i}`, size]))); return dir; };
  const say = (what: string, ms = 0) => console.log(`ZZ ${process.env.BIN} ${MODE} ${what} ${ms}`);
  const peak = { page: 0, browser: 0 }; const watch = setInterval(() => { const now = memory(join(scratch, "profile")); peak.page = Math.max(peak.page, now.page); peak.browser = Math.max(peak.browser, now.browser); }, 300);
  const hang = page.waitForEvent("crash", { timeout: 580_000 }).then(() => { throw new Error("CRASH"); }); hang.catch(() => {});
  const once = async (name: string) => { const from = await make(name); const t = Date.now();
    if (MODE === "large") await phone.chooseFiles(from); else await phone.chooseFolder(from);
    if (MODE.endsWith("folder")) {
      await pc.transfer(name).getByRole("button", { name: "Accept into folder…" }).click(); await pc.transfer(name).getByText(/Saved in the folder|In the folder/).waitFor({ timeout: 500_000 }); const ms = Date.now() - t;
      const got = await page.evaluate(async () => { const out: Record<string, string> = {}; const walk = async (d: FileSystemDirectoryHandle, at: string) => { for await (const [n, h] of d.entries()) { if (h.kind === "directory") await walk(h as FileSystemDirectoryHandle, `${at}${n}/`); else { const b = await crypto.subtle.digest("SHA-256", await (await (h as FileSystemFileHandle).getFile()).arrayBuffer()); out[at + n] = Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join(""); } } }; await walk(await navigator.storage.getDirectory(), ""); return out; });
      const want = inFolder(name, await contentsOf(from)); const keys = Object.keys(want); return [keys.length === Object.keys(got).length && keys.every((k) => got[k] === want[k]), ms] as const;
    }
    const d = await pc.accept(name, 500_000); const ms = Date.now() - t;
    if (MODE === "large") return [(await hashFile(d.path)) === (await hashFile(from)), ms] as const;
    const got = await unzip(d.path, scratch); const want = inFolder(name, await contentsOf(from)); const keys = Object.keys(want); return [keys.length === Object.keys(got).length && keys.every((k) => got[k] === want[k]), ms] as const; };
  try { for (const name of MODE === "second" ? ["one", "two"] : ["one"]) { const [same, ms] = await Promise.race([once(name), hang as Promise<never>]); say(`${name} ${same ? "SAME" : "DIFFERENT"} page ${Math.round(peak.page)} browser ${Math.round(peak.browser)} MB, ms`, ms); } }
  catch (e) { say(crashed || String(e).includes("rash") ? "CRASH" : `ERROR ${String(e).split("\n")[0].slice(0, 120)}`); }
  clearInterval(watch); await c.close().catch(() => {});
});
