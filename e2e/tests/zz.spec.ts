import { readFile } from "node:fs/promises"; import { join } from "node:path";
import type { BrowserContext, Page } from "@playwright/test";
import { Device } from "../support/device"; import { hashFile, makeFiles, unzip, contentsOf, inFolder, MIB } from "../support/files";
import { test as t0, expect, PIN, serveArgs } from "../support/test";
const test = t0.extend({ server: async ({ start, saveDir }: any, use: any) => { await use(await start("serve", ...serveArgs(saveDir, 0))); } });
const DIST = "/tmp/claude-0/s/990314638959/scratchpad/review-direct/chk/web/dist";
const types: Record<string, string> = { js: "text/javascript", css: "text/css", html: "text/html", svg: "image/svg+xml" };
async function ctx(browser: any) { const c: BrowserContext = await browser.newContext();
  await c.addInitScript(() => { const w = window as any; w.hold = null; w.folderName = "one";
    if (!("FileSystemFileHandle" in window)) return;
    const real = FileSystemFileHandle.prototype.createWritable;
    FileSystemFileHandle.prototype.createWritable = async function (...a: any[]) { if (w.deny?.includes(this.name)) throw new DOMException("", "NotAllowedError"); const s: any = await real.apply(this, a as any); const wr = s.write.bind(s);
      s.write = async (d: any) => { if (w.hold?.includes(this.name)) { w.holding = true; await new Promise<void>((r) => { w.go = r; }); } return wr(d); }; return s; };
    w.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle(w.folderName, { create: true });
  }); return c; }
async function dev(c: BrowserContext, addr: string, name: string) { const p = await c.newPage(); p.on("dialog", (d) => d.accept()); p.on("filechooser", () => {}); const d = new Device(p, name); await d.pair(addr, PIN); return d; }
const walk = (p: Page) => p.evaluate(async () => { const out: Record<string, string> = {}; const w = async (f: any, at: string) => { for await (const [n, h] of f.entries()) { if (h.kind === "directory") { await w(h, `${at}${n}/`); continue; } const file = await h.getFile(); const b = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer())); out[at + n] = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join(""); } }; await w(await navigator.storage.getDirectory(), ""); return out; });
const FILES = { "a.bin": 20 * MIB + 5, "b.bin": 12 * MIB, "c.txt": 10, "empty.txt": 0 };
async function owner(c: BrowserContext, server: any) { const p = await c.newPage(); p.on("console", (m) => m.type() === "error" && console.log("CONSOLE", m.text())); p.on("dialog", (d) => d.accept()); await p.goto(server.ownerLink); const d = new Device(p, COMPUTER); await d.isReady(); return d; }
const COMPUTER = "office-pc";
async function setup(browser: any, server: any, scratch: string, local = true) {
  const addr = server.address; const rc = await ctx(browser), sc = await ctx(browser);
  const trip = join(scratch, "Trip"); await makeFiles(trip, FILES);
  const recv = local ? await owner(rc, server) : await dev(rc, addr, "Receiver"), send = await dev(sc, server.address, "Sender"); return { rc, sc, addr, trip, recv, send, want: inFolder("Trip", await contentsOf(trip)) }; }
const into = (d: Device) => d.page.getByRole("button", { name: "Accept into folder…" }).last().click();
const show = async (d: Device) => (await d.page.getByRole("listitem", { name: "Trip" }).allInnerTexts()).map((t) => t.replace(/\s+/g, " "));

test("A second try during saving, then as a download", async ({ browser, server, scratch }) => {
  const { recv, send, trip, want } = await setup(browser, server, scratch);
  await recv.page.evaluate(() => { (window as any).hold = ["b.bin"]; });
  await send.sendTo(COMPUTER, "Directly"); await send.chooseFolder(trip); await into(recv);
  await recv.page.waitForFunction(() => (window as any).holding); await recv.page.waitForTimeout(500);
  await send.chooseFolder(trip); await recv.page.waitForTimeout(1500);
  console.log("A while held: recv", await show(recv), "send", await show(send));
  await recv.page.evaluate(() => (window as any).go());
  const { path } = await recv.accept("Trip"); await expect(send.transfer("Trip")).toContainText(`${COMPUTER} has it`);
  expect(await unzip(path, scratch)).toEqual(want); console.log("A ok", await walk(recv.page) );
});
test("A3 sent twice more during saving", async ({ browser, server, scratch }) => {
  const { recv, send, trip } = await setup(browser, server, scratch);
  await recv.page.evaluate(() => { (window as any).hold = ["b.bin"]; });
  await send.sendTo(COMPUTER, "Directly"); await send.chooseFolder(trip); await into(recv);
  await recv.page.waitForFunction(() => (window as any).holding); await recv.page.waitForTimeout(500);
  await send.chooseFolder(trip); await recv.page.waitForTimeout(1500); await send.chooseFolder(trip); await recv.page.waitForTimeout(1500);
  await recv.page.evaluate(() => (window as any).go()); await recv.page.waitForTimeout(1000);
  console.log("A3 before accept: recv", await show(recv));
  await recv.page.getByRole("button", { name: "Accept", exact: true }).click(); await expect(send.transfer("Trip")).toContainText("has it"); await recv.page.waitForTimeout(500);
  console.log("A3 after Accept: recv", await show(recv), "send", await show(send));
});
test("B reload during saving", async ({ browser, server, scratch }) => {
  const { recv, send, trip, want } = await setup(browser, server, scratch);
  await recv.page.evaluate(() => { (window as any).hold = ["b.bin"]; });
  await send.sendTo(COMPUTER, "Directly"); await send.chooseFolder(trip); await into(recv);
  await recv.page.waitForFunction(() => (window as any).holding); await recv.page.waitForTimeout(500);
  await recv.page.reload(); await recv.isReady(); await into(recv);
  await expect(send.transfer("Trip")).toContainText(`${COMPUTER} has it`);
  const got = await walk(recv.page); console.log("B", Object.entries(got).map(([k, v]) => `${k}=${v.slice(0, 6)}`), "want", Object.entries(want).map(([k, v]) => `${k}=${v.slice(0, 6)}`));
});
test("C cancelled, folder deleted, sent again into a new one", async ({ browser, server, scratch }) => {
  const { recv, send, trip } = await setup(browser, server, scratch);
  await recv.page.evaluate(() => { (window as any).hold = ["b.bin"]; });
  await send.sendTo(COMPUTER, "Directly"); await send.chooseFolder(trip); await into(recv);
  await recv.page.waitForFunction(() => (window as any).holding); await recv.page.waitForTimeout(500);
  await recv.page.reload(); await recv.isReady(); // closed in the middle
  await recv.page.evaluate(async () => { await (await navigator.storage.getDirectory()).removeEntry("one", { recursive: true }); (window as any).folderName = "two"; });
  await into(recv); await expect(send.transfer("Trip")).toContainText(`${COMPUTER} has it`); await expect(recv.transfer("Trip")).toContainText("Saved on this device");
  console.log("C files sent", Object.keys(FILES), "on disk", Object.keys(await walk(recv.page)), "recv", await show(recv), "send", await show(send));
});
test("D two tabs, folder in one and download in the other", async ({ browser, server, scratch }) => {
  test.setTimeout(100_000);
  const { recv, rc, send, sc, trip, want } = await setup(browser, server, scratch);
  const p2 = await rc.newPage(); await p2.goto(recv.page.url()); const tab2 = new Device(p2, "x"); await tab2.isReady();
  const send2 = new Device(await sc.newPage(), "Sender"); send2.page.on("filechooser", () => {}); send2.page.on("dialog", (d) => d.accept()); await send2.page.goto(send.page.url()); await send2.isReady(); await p2.waitForTimeout(1500);
  const asks = async (p: Page) => (await p.getByRole("button", { name: "Accept into folder…" }).count()) > 0;
  const offer = async (from: Device, wanted?: Page) => { const labels = await from.page.locator('[role=radiogroup] >> nth=0').getByRole("radio").evaluateAll((r) => r.map((x: any) => x.getAttribute("aria-label") ?? x.closest("label")?.innerText)); console.log("D choices", labels);
    const radios = from.page.locator('[role=radiogroup] >> nth=0').getByRole("radio");
    for (let i = 0; i < labels.length; i++) { if (!labels[i]?.includes("office-pc")) continue; await radios.nth(i).check(); const dir = from.page.getByRole("radio", { name: "Directly" }); if (await dir.count()) await dir.check(); await from.chooseFolder(trip); await from.page.waitForTimeout(1500);
      for (const p of [recv.page, p2]) if (await asks(p) && (!wanted || p === wanted)) return p; } return null; };
  const one = await offer(send); if (!one) throw new Error("no offer"); const two = one === p2 ? recv.page : p2;
  await one.evaluate(() => { (window as any).hold = ["b.bin"]; }); await one.getByRole("button", { name: "Accept into folder…" }).click(); await one.waitForFunction(() => (window as any).holding);
  if (!(await offer(send2, two))) throw new Error("second tab got no offer");
  const dl = new Device(two, "y").accept("Trip"); await two.waitForTimeout(300); await one.evaluate(() => (window as any).go());
  expect(await unzip((await dl).path, scratch)).toEqual(want); await one.waitForTimeout(1500);
  console.log("D one", await show(new Device(one, "")), "two", await show(new Device(two, "")), Object.keys(await walk(one)), "send", await show(send), "send2", await show(send2));
  const got = await walk(one); for (const [k, v] of Object.entries(want)) expect(got[`one/${k}`]).toBe(v);
});
test("E plain http on the network address, sent twice, sender cancels between", async ({ browser, server, scratch }) => {
  const { recv, send, trip, want } = await setup(browser, server, scratch, false);
  
  await send.sendTo("Receiver", "Directly"); await send.chooseFolder(trip); await recv.page.waitForTimeout(700);
  const first = recv.download(recv.page.getByRole("button", { name: "Accept", exact: true })).catch(() => null); await recv.page.waitForTimeout(150);
  await send.chooseFolder(trip); const f = await first.then((x) => x, () => null); if (f) expect(await unzip(f.path, scratch)).toEqual(want);
  if (await recv.page.getByRole("button", { name: "Accept", exact: true }).count()) { const s = await recv.accept("Trip"); expect(await unzip(s.path, scratch)).toEqual(want); }
  await expect(send.transfer("Trip").first()).toContainText("Receiver has it"); console.log("E ok, first download came:", !!f);
});
test("F folder permission gone midway, then again", async ({ browser, server, scratch }) => {
  const { recv, send, trip, want } = await setup(browser, server, scratch);
  await recv.page.evaluate(() => { (window as any).deny = ["b.bin"]; });
  await send.sendTo(COMPUTER, "Directly"); await send.chooseFolder(trip); await into(recv);
  await expect(recv.transfer("Trip")).toContainText("no longer allows"); await expect(send.transfer("Trip")).toContainText("Cancelled");
  await recv.page.evaluate(() => { (window as any).deny = null; }); await send.chooseFolder(trip); await into(recv);
  await expect(send.transfer("Trip")).toContainText(`${COMPUTER} has it`); expect(await walk(recv.page)).toEqual(inFolder("one", want)); console.log("F ok");
});

test("G reload during saving, not accepted again", async ({ browser, server, scratch }) => {
  const { recv, send, trip } = await setup(browser, server, scratch);
  await recv.page.evaluate(() => { (window as any).hold = ["b.bin"]; });
  await send.sendTo(COMPUTER, "Directly"); await send.chooseFolder(trip); await into(recv);
  await recv.page.waitForFunction(() => (window as any).holding); await recv.page.waitForTimeout(500);
  console.log("G before", Object.keys(await walk(recv.page)));
  await recv.page.reload(); await recv.isReady(); await recv.page.waitForTimeout(1500);
  console.log("G after", Object.keys(await walk(recv.page)));
});
test("H many small files into a folder", async ({ browser, server, scratch }) => {
  const { recv, send } = await setup(browser, server, scratch);
  const many = join(scratch, "Many"); await makeFiles(many, Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`${i}.txt`, 100])));
  await send.sendTo(COMPUTER, "Directly"); await send.chooseFolder(many); await expect(recv.page.getByRole("button", { name: "Accept into folder…" })).toBeVisible();
  const t = Date.now(); await into(recv); await expect(recv.transfer("Many")).toContainText("Saved on this device", { timeout: 90_000 });
  console.log("H ms", Date.now() - t, "files", Object.keys(await walk(recv.page)).length);
});
