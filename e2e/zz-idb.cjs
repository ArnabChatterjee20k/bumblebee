const { chromium } = require("playwright"); const http = require("node:http"); const fs = require("node:fs"); const os = require("node:os"); const path = require("node:path");
const [modes, tries, size] = [process.argv[2].split(","), Number(process.argv[3]), Number(process.argv[4] || 4096)]; const N = Number(process.argv[5] || 10000);
(async () => {
  const srv = http.createServer((_, r) => { r.setHeader("content-type", "text/html"); r.end("<p>x"); }).listen(0, "127.0.0.1"); await new Promise((r) => srv.on("listening", r));
  for (const mode of modes) { const out = [];
    for (let i = 0; i < tries; i++) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "idb-")); const c = await chromium.launchPersistentContext(dir); const p = await c.newPage(); let crashed; const crash = new Promise((ok) => p.on("crash", () => { crashed = true; ok("CRASH"); }));
      await p.goto(`http://127.0.0.1:${srv.address().port}/`);
      const work = p.evaluate(async ([mode, size, N]) => {
        const db = await new Promise((ok, no) => { const r = indexedDB.open("x"); r.onupgradeneeded = () => r.result.createObjectStore("c"); r.onsuccess = () => ok(r.result); r.onerror = no; });
        const bytes = mode.startsWith("bytes");
        for (let i = 0; i < N; i += 200) await new Promise((ok, no) => { const t = db.transaction("c", "readwrite"); for (let j = i; j < Math.min(N, i + 200); j++) { const d = new Uint8Array(size); t.objectStore("c").put(bytes ? d.buffer : new Blob([d]), [j, 0]); } t.oncomplete = ok; t.onabort = () => no(t.error); });
        const root = await navigator.storage.getDirectory(); const t0 = performance.now(); const files = []; let next = 0;
        const one = async (i) => {
          const pieces = await new Promise((ok) => { const r = db.transaction("c").objectStore("c").getAll(IDBKeyRange.bound([i], [i, []])); r.onsuccess = () => ok(r.result); }); const [piece] = pieces;
          if (mode === "wrap" || mode === "bytes") files.push(new Blob(pieces));
          else if (mode === "read-wrap") { await piece.arrayBuffer(); files.push(new Blob(pieces)); }
          else if (mode === "slice") { await piece.slice(0, 1e7).arrayBuffer(); }
          else if (mode === "plain") files.push(piece);
          else if (mode === "read-plain") { await piece.arrayBuffer(); files.push(piece); }
          else if (mode === "read") await piece.arrayBuffer();
          else if (mode.startsWith("write")) { const h = await root.getFileHandle(`f${i}`, { create: true }); const w = await h.createWritable(); if (mode === "write-wrap") await w.write(new Blob(pieces)); if (mode === "write-piece") await w.write(piece); if (mode === "write-bytes") await w.write(await piece.arrayBuffer()); await w.close(); }
        };
        await Promise.all(Array.from({ length: mode.startsWith("write") ? 50 : 1 }, async () => { while (next < N) await one(next++); }));
        let total = 0; if (files.length) { const all = new Blob(files); total = (await all.slice(0, 1000).arrayBuffer()).byteLength + all.size; }
        return `ok ${Math.round(performance.now() - t0)}ms ${total}`;
      }, [mode, size, N]).catch((e) => crashed ? "CRASH" : String(e).split("\n")[0]);
      out.push(await Promise.race([work, crash, new Promise((ok) => setTimeout(ok, 90000, "slow"))])); await c.close().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true });
    } console.log(mode.padEnd(12), out.filter((x) => x === "CRASH").length, "of", tries, "|", [...new Set(out)].slice(0, 3).join(" ; ")); }
  srv.close();
})();
