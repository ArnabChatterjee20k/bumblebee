import { chromium } from "playwright-core"; import http from "node:http"; import { mkdtempSync, rmSync } from "node:fs";
const S = process.env.S; const srv = http.createServer((q, r) => { r.setHeader("content-type", "text/html"); r.end("<title>x</title>"); }).listen(47921, "0.0.0.0");
const [, , list, rounds, READS] = process.argv; const tally = {}; const names = list.split(",");
for (const n of names) tally[n] = { crashed: 0, fine: 0, badMsg: 0, reads: 0, other: [] };
for (let i = 0; i < +rounds; i++) for (const name of names) { // alternating, so load is shared
  const T = tally[name]; const dir = mkdtempSync(`${S}/bw/p-`); const c = await chromium.launchPersistentContext(dir, { executablePath: process.env.CHROME, args: ["--no-sandbox", "--no-proxy-server", "--js-flags=--expose-gc"] });
  const p = await c.newPage(); let dead, last = 0; const died = new Promise((r) => { dead = r; }); p.on("crash", () => dead("crash")); p.on("console", (m) => { last = +m.text(); });
  await p.goto("http://192.0.2.2:47921/");
  const run = p.evaluate(async ([name, READS]) => {
   const o = new Set(name.split("-")), P = +(name.match(/p(\d+)/)[1]), N = P > 50 ? 10 : 300; const db = await new Promise((r) => { const q = indexedDB.open("t", 1); q.onupgradeneeded = () => q.result.createObjectStore("c"); q.onsuccess = () => r(q.result); });
   const t = db.transaction("c", "readwrite"); for (let f = 0; f < N; f++) for (let k = 0; k < P; k++) t.objectStore("c").put(new Blob([new Uint8Array(4000).fill(f % 251)]), [f, k]); await new Promise((r) => { t.oncomplete = r; });
   gc(); await new Promise((r) => setTimeout(r, 300));
   const weak = new WeakMap(), all = window.all = []; let bad = 0;
   const get = (f) => new Promise((r) => { const t = db.transaction("c"); const q = t.objectStore("c").getAll(IDBKeyRange.bound([f], [f, []])); if (o.has("tx")) t.oncomplete = () => r(q.result); else q.onsuccess = () => r(q.result); });
   const file = async (f) => { const pieces = await get(f); if (o.has("strong")) all.push(pieces); if (o.has("ready")) await Promise.all(pieces.map((x) => x.arrayBuffer())); if (o.has("same") && P === 1) return pieces[0]; const w = new Blob(pieces); if (o.has("weak")) weak.set(w, pieces); if (o.has("strong")) all.push(w); return w; };
   for (let i = 0; i < READS; i++) { const f = i % N; if (i % 100 === 0) console.log(i); const w = await file(f); if (o.has("gc")) gc(); const s = o.has("slice") ? w.slice(0, 8e6) : w; if (o.has("strong")) all.push(s); const u = new Uint8Array(await s.arrayBuffer()); if (u.length !== 4000 * P || u[0] !== f % 251) bad++; }
   return "bad=" + bad; }, [name, +READS]).catch((e) => "ERR " + e.message.split("\n")[0]);
  const r = await Promise.race([run, died]); const late = await Promise.race([died, new Promise((x) => setTimeout(() => x(""), 300))]);
  if (r === "crash" || late === "crash" || /crash/i.test(r)) { T.crashed++; T.reads += last; } else if (r === "bad=0") { T.fine++; T.reads += +READS; } else T.other.push(r); console.log(name, r === "crash" || late === "crash" || /crash/i.test(r) ? "CRASH at " + last : r); await c.close().catch(() => {}); rmSync(dir, { recursive: true, force: true }); }
for (const n of names) console.log(n.padEnd(20), "crashed", tally[n].crashed, "| fine", tally[n].fine, "| reads", tally[n].reads, tally[n].other.slice(0, 2));
srv.close(); process.exit(0);
