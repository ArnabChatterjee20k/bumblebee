import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { promisify } from "node:util";
import { createRequire } from "node:module";
const { chromium } = createRequire(`${process.cwd()}/package.json`)("@playwright/test");
export { chromium };
const run = promisify(execFile);
export const PAGES = "https://arnabchatterjee20k.github.io/bumblebee/";
export const CHROME = "com.android.chrome";
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export const mine = Object.values(networkInterfaces()).flat().find((a) => a.family === "IPv4" && !a.internal && !a.address.startsWith("172.17")).address;
export const log = (...a) => console.log(...a);

export class Phone {
  constructor(serial) { this.serial = serial; }
  async adb(...args) {
    const { stdout } = await run("adb", ["-s", this.serial, ...args], { maxBuffer: 1 << 26, timeout: 60000 });
    return stdout.replaceAll("\r", "").trim();
  }
  sh(line) { return this.adb("shell", line).catch((e) => `ERR ${String(e.stderr || e.message).trim().slice(0, 300)}`); }
  async chrome(flags = "", { clear = true, permission } = {}) {
    await this.browser?.close().catch(() => {});
    await this.sh(`am force-stop ${CHROME}`);
    if (clear) await this.sh(`pm clear ${CHROME}`);
    await this.sh(`pm grant ${CHROME} android.permission.POST_NOTIFICATIONS`);
    await this.sh(`pm grant ${CHROME} android.permission.CAMERA`);
    if (permission) log(`  pm ${permission}: "${await this.sh(`pm ${permission} ${CHROME} android.permission.ACCESS_LOCAL_NETWORK`)}"`);
    await this.sh(`am set-debug-app --persistent ${CHROME}`);
    await this.sh(`echo '_ --disable-fre --no-default-browser-check --no-first-run ${flags}' > /data/local/tmp/chrome-command-line`);
    await this.sh("input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard");
    await this.sh(`am start -a android.intent.action.VIEW -d about:blank ${CHROME}`);
    const port = await this.adb("forward", "tcp:0", "localabstract:chrome_devtools_remote");
    for (let i = 0; ; i++) {
      try { this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { noDefaults: true, timeout: 8000 }); break; }
      catch (e) { if (i > 30) throw e; if (i % 6 === 5) await this.sh(`am start -a android.intent.action.VIEW -d about:blank ${CHROME}`); await wait(2000); }
    }
    this.page = this.browser.contexts()[0].pages()[0];
    this.page.on("console", (m) => log("  [console]", m.text().slice(0, 300)));
    return this.page;
  }
  async screen() {
    for (let i = 0; i < 5; i++) {
      const xml = await this.adb("exec-out", "uiautomator dump /dev/tty").catch(() => "");
      if (xml.includes("<node")) {
        return [...xml.matchAll(/<node [^>]*>/g)].map(([n]) => {
          const v = (k) => new RegExp(` ${k}="([^"]*)"`).exec(n)?.[1] ?? "";
          const b = (v("bounds").match(/\d+/g) ?? []).map(Number);
          return { text: v("text") || v("content-desc"), pkg: v("package"), x: (b[0] + b[2]) / 2, y: (b[1] + b[3]) / 2 };
        }).filter((i) => i.text);
      }
      await wait(700);
    }
    return [];
  }
  /** As if the person had answered the question for the camera. */
  async camera(allowed) {
    const c = await this.browser.newBrowserCDPSession();
    const r = await c.send("Browser.setPermission", { permission: { name: "camera" }, setting: allowed ? "granted" : "prompt", origin: new URL(PAGES).origin }).then(() => "ok", (e) => e.message);
    if (r !== "ok") log("  camera:", r);
  }
  async ip(dev = "wlan0") {
    for (let i = 0; i < 30; i++) { const ip = (await this.sh(`ip -4 -o addr show ${dev}`)).match(/inet ([\d.]+)/)?.[1]; if (ip) return ip; await wait(2000); }
  }
  async read() { return [...new Set((await this.screen()).map((i) => i.text))].join(" | ").slice(0, 900); }
  async tap(re) {
    const it = (await this.screen()).find((i) => re.test(i.text));
    if (it) { await this.sh(`input tap ${Math.round(it.x)} ${Math.round(it.y)}`); await wait(1500); }
    return it?.text ?? null;
  }
}
export const serve = (port) => new Promise((ok) => {
  const seen = [];
  const s = createServer((q, r) => { seen.push(q.socket.remoteAddress + " " + q.url); r.setHeader("access-control-allow-origin", "*"); r.end("<title>local</title><h1>A page on a private address</h1>"); });
  s.listen(port, "0.0.0.0", () => ok({ s, seen }));
});
/** In the page: makes window.pc and gathers. */
export async function gather(camera) {
  const errors = [];
  let stream = null;
  if (camera) stream = await navigator.mediaDevices.getUserMedia({ video: true }).catch((e) => errors.push(`camera ${e.name}`) && null);
  const pc = new RTCPeerConnection();
  window.pc?.close(); window.pc = pc; window.states = [];
  window.channel = pc.createDataChannel("x", { negotiated: true, id: 0 });
  window.channel.onopen = () => { window.states.push("channel open"); window.channel.send("hello"); };
  window.channel.onmessage = (m) => window.states.push(`got ${m.data}`);
  pc.oniceconnectionstatechange = () => window.states.push(`ice ${pc.iceConnectionState}`);
  pc.onconnectionstatechange = () => window.states.push(`conn ${pc.connectionState}`);
  pc.onicecandidateerror = (e) => errors.push(`${e.errorCode} ${e.errorText}`);
  return { errors, camera: stream !== null };
}
export async function describe(remote) {
  const { pc } = window;
  if (remote) await pc.setRemoteDescription(remote);
  if (!remote || remote.type === "offer") {
    await pc.setLocalDescription();
    const t = Date.now();
    while (pc.iceGatheringState !== "complete" && Date.now() - t < 6000) await new Promise((r) => setTimeout(r, 50));
    return { type: pc.localDescription.type, sdp: pc.localDescription.sdp, gathering: pc.iceGatheringState, ms: Date.now() - t };
  }
}
export async function stats() {
  const out = [];
  const all = await window.pc.getStats();
  const name = (id) => { const c = all.get(id); return c ? `${c.candidateType} ${c.protocol} ${c.address ?? "?"}:${c.port} ${c.networkType ?? ""}` : id; };
  for (const s of all.values()) if (s.type === "candidate-pair") out.push(`${s.state} ${name(s.localCandidateId)} -> ${name(s.remoteCandidateId)} sent ${s.requestsSent}/${s.packetsSent}/${s.bytesSent} answered ${s.responsesReceived} asked ${s.requestsReceived} discarded ${s.packetsDiscardedOnSend}`);
  return { states: window.states, pairs: out };
}
export const candidates = (sdp) => sdp.split("\n").filter((l) => /^a=candidate.* udp /i.test(l)).map((l) => l.trim().split(" ").slice(2).join(" "));
export async function permissions() {
  const out = {};
  for (const name of ["local-network-access", "local-network", "loopback-network", "camera"])
    out[name] = await navigator.permissions.query({ name }).then((s) => s.state, (e) => e.name);
  return JSON.stringify(out);
}

export const CHROME_FLAGS = "--use-fake-device-for-media-stream";
/** Only what matters: the result, and pairs that did something. */
export const brief = (s) => `${s.states.join(", ")}\n     ${s.pairs.filter((p) => / wifi |unknown/.test(p) || /succeeded/.test(p)).join("\n     ")}`;
export async function open(phone) {
  for (let i = 0; i < 6; i++) {
    const r = await phone.page.goto(PAGES, { timeout: 30000 }).then((x) => x.status(), (e) => e.message.split("\n")[0]);
    if (r === 200) return; log("  pages:", r); await wait(3000);
  }
}
/** `answer`: what a person taps on both phones when a question is there. */
export async function connect(a, b, label, { cameras = [true, true], answer = [], gone = false } = {}) {
  await a.camera(cameras[0]); await b.camera(cameras[1]);
  const [p, q] = [a.page, b.page];
  const info = [await p.evaluate(gather, cameras[0]), await q.evaluate(gather, cameras[1])];
  const offer = await p.evaluate(describe, null), reply = await q.evaluate(describe, offer);
  if (gone) await q.evaluate(() => window.pc.close());
  await p.evaluate(describe, reply);
  log(`  -- ${label}: camera ${info.map((i) => i.camera)} errors ${JSON.stringify(info.flatMap((i) => i.errors))} gathered in ${offer.ms} ms`);
  log("  offers:", candidates(offer.sdp).join(" ; "), "\n  answers:", candidates(reply.sdp).join(" ; "));
  await wait(3000);
  for (const [n, page] of [["first", p], ["second", q]]) log(`  ${n} after 3 s:`, (await page.evaluate(stats)).pairs.join("\n     "));
  for (const [n, phone] of [["first", a], ["second", b]]) {
    const text = await phone.read(); const asks = /Allow|Block|nearby|wants to/.test(text) && !/^bumblebee/.test(text);
    if (asks) log(`  ${n} phone shows:`, text);
    for (const re of answer) { const t = await phone.tap(re); if (t) log(`  tapped "${t}" on the ${n}`); }
  }
  for (let i = 0; i < 25; i++) { if ((await p.evaluate(stats)).states.some((x) => /got|conn failed/.test(x))) break; await wait(1000); }
  const r = await p.evaluate(stats);
  log(`  => ${r.states.some((x) => /got/.test(x)) ? "CONNECTED" : "NOT CONNECTED"}`);
  log("  first:", brief(r)); log("  second:", brief(await q.evaluate(stats)));
}
