import { join, extname } from "node:path"; import { readFileSync, appendFileSync } from "node:fs";
import { Device } from "../support/device"; import { contentsOf, inFolder, makeFiles, unzip } from "../support/files"; import { expect, PIN, test } from "../support/test";
const D = process.env.DIST ?? "", COUNT = +(process.env.COUNT ?? 1), SIZE = +(process.env.SIZE ?? 1), LOG = process.env.LOG ?? "";
for (let n = 0; n < +(process.env.TIMES ?? 1); n++) test(`t${n}`, async ({ browser, server, newDevice, scratch }) => {
  test.setTimeout(240_000); const swap = async (c: any) => c.route((u: URL) => u.pathname === "/" || u.pathname.startsWith("/assets/"), (r: any) => { const q = new URL(r.request().url()).pathname; const f = join(D, q === "/" ? "index.html" : q); return r.fulfill({ body: readFileSync(f), contentType: { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }[extname(f)] ?? "application/octet-stream" }); });
  const make = async (dir: string, name: string) => { const c = await browser.browserType().launchPersistentContext(join(scratch, dir), { executablePath: process.env.CHROME }); await swap(c); const d = new Device(await c.newPage(), name); await d.pair(server.address, PIN); return { c, d }; };
  const a = await make("pa", "Asha"), b = await make("pb", "Meera"); let crash = false; let gone: any; const died = new Promise((r) => { gone = r; }); b.d.page.on("crash", () => { crash = true; gone("crash"); }); a.d.page.on("crash", () => gone("sender crash"));
  const folder = join(scratch, "Notes"); await makeFiles(folder, Object.fromEntries(Array.from({ length: COUNT }, (_, i) => [`note ${i}.txt`, SIZE])));
  await a.d.sendTo("Meera", "Directly"); await a.d.chooseFolder(folder); const t0 = Date.now();
  const r = await Promise.race([died, b.d.accept("Notes", 170_000).then((z) => z, (e) => new Promise((k) => setTimeout(() => k("ERR " + String(e.message).split("\n")[0]), 500)))]) as any;
  let out = typeof r === "string" ? r : "arrived"; if (typeof r !== "string") { try { expect(await unzip(r.path, scratch)).toEqual(inFolder("Notes", await contentsOf(folder))); out = "whole"; } catch { out = "DIFFERENT"; } }
  appendFileSync(LOG, `${D.split("/").pop()} ${COUNT}x${SIZE} ${crash ? "CRASH" : out} ${Math.round((Date.now() - t0) / 1000)}s\n`); await a.c.close(); await b.c.close(); });
