import { PAGES, Phone, candidates, describe, gather, log, stats, wait } from "./lib.mjs";
const A = new Phone(process.argv[2]), B = new Phone(process.argv[3]);
const say = async (p, line) => log(`$ ${p === A ? "A" : "B"}: ${line}\n${await p.sh(line)}`);
await say(A, "cmd wifi set-wifi-enabled disabled"); await wait(4000);
await say(A, "cmd wifi start-softap beehive wpa2 honeyhoney"); await wait(12000);
await say(A, "ip -o addr; ip route show table all | grep -v ' table local' | head -20; dumpsys tethering | grep -A25 'Tether state'");
await say(A, "dumpsys connectivity trafficcontroller | grep LocalNetAccessKey");
await say(B, "cmd wifi forget-network 0; cmd wifi connect-network beehive wpa2 honeyhoney"); await wait(20000);
await say(B, "cmd wifi status | head -6; ip -o -4 addr; cmd wifi list-scan-results; cmd wifi list-networks");
const aip = (await A.sh("ip -4 -o addr")).split("\n").filter((l) => /wlan|ap_|swlan|softap/.test(l)).map((l) => l.match(/inet ([\d.]+)/)[1])[0];
log("A in its hotspot:", aip); await say(B, `ping -c 3 -W 2 ${aip}`);
const fake = "--use-fake-device-for-media-stream";
for (const p of [A, B]) { await p.chrome(fake); log("pages:", await p.page.goto(PAGES, { timeout: 40000 }).then((x) => x.status(), (e) => e.message.split("\n")[0])); }
for (const [ca, cb] of [[false, false], [true, false], [false, true], [true, true]]) for (const [a, b, who] of [[A, B, "A (hotspot) first"], [B, A, "B (guest) first"]]) {
  const cam = a === A ? [ca, cb] : [cb, ca];
  try {
    await a.camera(cam[0]); await b.camera(cam[1]);
    const i = [await a.page.evaluate(gather, cam[0]), await b.page.evaluate(gather, cam[1])];
    const offer = await a.page.evaluate(describe, null), answer = await b.page.evaluate(describe, offer); await a.page.evaluate(describe, answer);
    log(`\n##### camera: hotspot ${ca}, guest ${cb}; ${who} ${JSON.stringify(i)}`); log("offers:", candidates(offer.sdp), "answers:", candidates(answer.sdp));
    for (let k = 0; k < 20; k++) { if ((await a.page.evaluate(stats)).states.some((x) => /got|conn failed/.test(x))) break; await wait(1000); }
    log("first:", JSON.stringify(await a.page.evaluate(stats), null, 1)); log("second:", JSON.stringify(await b.page.evaluate(stats), null, 1));
  } catch (e) { log("FAILED", String(e.message).slice(0, 400)); }
}
process.exit(0);
