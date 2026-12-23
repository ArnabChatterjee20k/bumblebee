import { readFileSync } from "node:fs";
import type { Page } from "@playwright/test";
import { makeFile } from "../support/files";
import { phoneIsFirefox, test } from "../support/wifi-test";

/** Busy processors out of all, and the busiest programs, since the last call. */
function cpu() {
  const ticks = readFileSync("/proc/stat", "utf8").split("\n")[0]?.trim().split(/\s+/).slice(1).map(Number) ?? [];
  const all = ticks.slice(0, 8).reduce((a, b) => a + b, 0);
  return { all, idle: (ticks[3] ?? 0) + (ticks[4] ?? 0), soft: ticks[6] ?? 0, sys: ticks[2] ?? 0 };
}
async function during(what: string, bytes: number, work: () => Promise<unknown>) {
  const a = cpu();
  const start = performance.now();
  await work();
  const seconds = (performance.now() - start) / 1000;
  const b = cpu();
  const share = (x: number) => Math.round((400 * x) / (b.all - a.all)) / 100;
  console.log(`RESULT | ${phoneIsFirefox ? "Firefox" : "Chrome"} | ${what} | ${(bytes / 1e6 / seconds).toFixed(1)} MB/s | busy ${share(b.all - a.all - (b.idle - a.idle))} of 4, kernel ${share(b.sys - a.sys)}, network ${share(b.soft - a.soft)}`);
}

/** Data channels and nothing else: no files, no hashing, no storage. */
async function raw(from: Page, to: Page, address: string, bytes: number, lanes: number, limit: number) {
  const make = (page: Page, sender: boolean) =>
    page.evaluate(({ lanes, sender }) => {
      const w = window as any;
      w.pcs = []; w.chs = []; w.ice = [];
      for (let i = 0; i < lanes; i++) {
        const pc = new RTCPeerConnection();
        w.ice[i] = [];
        pc.onicecandidate = (e) => e.candidate && w.ice[i].push(e.candidate.toJSON());
        const ch = pc.createDataChannel("d", { negotiated: true, id: 1 });
        ch.binaryType = "arraybuffer";
        let got = 0, told = 0;
        if (!sender) { w.got = 0; ch.onmessage = (e) => { got += e.data.byteLength; w.got += e.data.byteLength; if (got - told >= 65536) { told = got; ch.send(String(got)); } }; }
        w.pcs.push(pc); w.chs.push(ch);
      }
    }, { lanes, sender });
  await make(from, true); await make(to, false);
  for (let i = 0; i < lanes; i++) {
    const describe = (page: Page, remote: any) => page.evaluate(async ({ i, remote }) => {
      const pc = (window as any).pcs[i];
      if (remote) await pc.setRemoteDescription(remote);
      if (!remote || remote.type === "offer") await pc.setLocalDescription();
      await new Promise((r) => setTimeout(r, 1500));
      return pc.localDescription.toJSON();
    }, { i, remote });
    const offer = await describe(from, null);
    const answer = await describe(to, offer);
    await describe(from, answer);
    const [a, b] = [await from.evaluate((i) => (window as any).ice[i], i), await to.evaluate((i) => (window as any).ice[i], i)];
    const addr = address.split(",");
    const add = (page: Page, list: any[], ip: string) => page.evaluate(async ({ i, list, ip }) => {
      for (const c of list) for (const one of [c, { ...c, candidate: c.candidate.replace(/[\w-]+\.local/, ip) }]) await (window as any).pcs[i].addIceCandidate(one).catch(() => {});
    }, { i, list, ip });
    await add(to, a, addr[0] ?? ""); await add(from, b, addr[1] ?? "");
  }
  await from.evaluate(() => Promise.all((window as any).chs.map((c: any) => c.readyState === "open" || new Promise((r) => { c.onopen = r; }))));
  await during(`raw, ${lanes} x ${limit / 1024} KiB`, bytes, () =>
    from.evaluate(({ bytes, limit }) => {
      const message = new Uint8Array(65536);
      let left = bytes;
      return Promise.all((window as any).chs.map((ch: any) => new Promise<void>((done) => {
        let sent = 0, ok = 0;
        const fill = () => {
          while (left > 0 && sent - ok < limit) { ch.send(message); sent += 65536; left -= 65536; }
          if (left <= 0 && sent - ok < 65536 * 2) done();
        };
        ch.onmessage = (e: any) => { ok = Number(e.data); fill(); };
        fill();
      })));
    }, { bytes, limit }),
  );
  for (const page of [from, to]) await page.evaluate(() => (window as any).pcs.forEach((pc: any) => pc.close()));
}

test.use({ megabits: Number(process.env.MEGABITS ?? 400) });
test("what limits it", async ({ wifi, phone, otherPhone, scratch }) => {
  test.setTimeout(600_000);
  const size = 400e6;
  const film = await makeFile(scratch, "film.mp4", size);
  for (let round = 0; round < 2; round++) {
    await phone.sendTo(otherPhone.name, "Directly");
    await phone.chooseFiles(film);
    const row = otherPhone.transfer("film.mp4").filter({ hasText: "wants to send you this" });
    await row.waitFor();
    await during("app", size, async () => {
      const downloading = otherPhone.page.waitForEvent("download", { timeout: 90_000 });
      await row.getByRole("button", { name: "Accept", exact: true }).click();
      await downloading;
    });
    for (const p of [otherPhone, phone]) await p.page.getByRole("button", { name: /Remove/ }).first().click();
  }
  const address = [phone, otherPhone].map((d) => wifi.device(d.name, "phone").address).join(",");
  for (const [lanes, kib] of [[1, 512], [1, 1024], [1, 2048], [2, 512], [2, 1024], [4, 256], [4, 512]] as const)
    await raw(phone.page, otherPhone.page, address, size / 2, lanes, kib * 1024);
});
