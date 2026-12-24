import { chromium } from "playwright-core"; import http from "node:http"; import { mkdtempSync, appendFileSync } from "node:fs";
const S = process.env.S; const srv = http.createServer((q, r) => { r.setHeader("content-type", "text/html"); r.end("<title>x</title>"); }).listen(47921, "0.0.0.0");
const kinds = process.argv[2].split(","), rounds = +process.argv[3], PIECES = +(process.argv[4] ?? 1);
for (const kind of kinds) { let crashed = 0, ok = 0, bad = 0, msg = new Set(), other = [];
 for (let i = 0; i < rounds; i++) {
  const c = await chromium.launchPersistentContext(mkdtempSync(`${S}/bw/p-`), { executablePath: process.env.CHROME, args: ["--no-sandbox", "--no-proxy-server", "--js-flags=--expose-gc", "--enable-logging=stderr"] , env: { ...process.env } });
  const p = await c.newPage(); let dead; const died = new Promise((r) => { dead = r; }); p.on("crash", () => dead("crash"));
  await p.goto("http://192.0.2.2:47921/");
  const run = p.evaluate(async ([kind, P]) => {
   const N = 300; const db = await new Promise((r) => { const q = indexedDB.open("t", 1); q.onupgradeneeded = () => q.result.createObjectStore("c"); q.onsuccess = () => r(q.result); });
   const t = db.transaction("c", "readwrite"); for (let f = 0; f < N; f++) for (let k = 0; k < P; k++) t.objectStore("c").put(new Blob([new Uint8Array(4000).fill(f % 251)]), [f, k]); await new Promise((r) => { t.oncomplete = r; });
   gc(); await new Promise((r) => setTimeout(r, 300));
   const keep = new WeakMap(); const get = (f) => new Promise((r) => { const q = db.transaction("c").objectStore("c").getAll(IDBKeyRange.bound([f], [f, []])); q.onsuccess = () => r(q.result); });
   const file = async (f, hold, force) => { const w = await (async () => { const pieces = await get(f); const w = new Blob(pieces); if (hold) keep.set(w, pieces); return w; })(); if (force) await gc({ type: "major", execution: "async" }); return w; };
   let bad = 0; const check = async (b, f) => { const u = new Uint8Array(await b.arrayBuffer()); if (u.length !== 4000 * P || u.some((x) => x !== f % 251)) bad++; };
   if (kind[0] === "f") { const hold = kind !== "file-old"; for (let f = 0; f < N; f++) { const w = await file(f, hold, true); await check(w, f); } }
   else { const hold = true; const z = await (async () => { const wholes = []; for (let f = 0; f < N; f++) { const w = await file(f, hold, false); await check(w, f); wholes.push(w); } const z = new Blob(wholes.flatMap((w) => [new Uint8Array(30), w])); if (kind === "zip-kept") keep.set(z, wholes); return z; })(); await gc({ type: "major", execution: "async" }); const u = new Uint8Array(await z.arrayBuffer()); if (u.length !== N * (30 + 4000 * P)) bad++; }
   return "ok bad=" + bad; }, [kind, PIECES]).catch((e) => "ERR " + e.message.split("\n")[0]);
  const r = await Promise.race([run, died]); const late = await Promise.race([died, new Promise((x) => setTimeout(() => x(""), 400))]);
  if (r === "crash" || late === "crash" || /crash/i.test(r)) crashed++; else if (r === "ok bad=0") ok++; else other.push(r); await c.close().catch(() => {}); }
 console.log(kind, "pieces", PIECES, "| crashed", crashed, "| fine", ok, "| other", other.slice(0, 3)); }
srv.close(); process.exit(0);
