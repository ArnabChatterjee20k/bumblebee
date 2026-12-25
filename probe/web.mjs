import { CHROME, PAGES, Phone, candidates, describe, gather, log, permissions, serve, stats, wait } from "./lib.mjs";
const A = new Phone(process.argv[2]), B = new Phone(process.argv[3]);
const { seen } = await serve(8099);
const FAKE = "--use-fake-device-for-media-stream --use-fake-ui-for-media-stream";
export const PERM = "android.permission.ACCESS_LOCAL_NETWORK";
const uid = (await A.sh(`pm list packages -U ${CHROME}`)).match(/uid:(\d+)/)[1];
const bip = (await B.sh("ip -4 -o addr show wlan0")).match(/inet ([\d.]+)/)?.[1];
log("chrome uid", uid, "B", bip);
const state = async () => log("  state:", await A.sh(`dumpsys package ${CHROME} | grep -m1 'LOCAL_NETWORK: granted'`), "| bpf:", await A.sh(`dumpsys connectivity trafficcontroller | grep '^ *${uid} '`), "| ping as Chrome:", (await A.sh(`su ${uid} ping -c 2 -W 2 ${bip} 2>&1 | tail -3`)).replaceAll("\n", " / "));

export async function connect(a, b, label, cameras = [true, true]) {
  const [p, q] = [a.page, b.page];
  const info = [await p.evaluate(gather, cameras[0]), await q.evaluate(gather, cameras[1])];
  const offer = await p.evaluate(describe, null), answer = await q.evaluate(describe, offer);
  await p.evaluate(describe, answer);
  log(`  -- ${label}: ${JSON.stringify(info)} gathering ${offer.gathering} ${offer.ms} ms`);
  log("  offers:", candidates(offer.sdp), "answers:", candidates(answer.sdp));
  await wait(3000); log("  screen A:", await a.read());
  for (let i = 0; i < 16; i++) { if ((await p.evaluate(stats)).states.some((x) => /got|conn failed/.test(x))) break; await wait(1000); }
  log("  A:", JSON.stringify(await p.evaluate(stats), null, 1)); log("  B:", JSON.stringify(await q.evaluate(stats), null, 1));
}
const open = async (phone) => { for (let i = 0; i < 3; i++) { const r = await phone.page.goto(PAGES, { timeout: 30000 }).then((x) => x.status(), (e) => e.message.split("\n")[0]); if (r === 200) return r; log("  pages:", r); } };
await B.chrome(FAKE); await open(B);
async function round(label, flags, before) {
  log(`\n########## ${label}`);
  try {
    await A.chrome(`${FAKE} ${flags}`); await before?.(); await state();
    if (!A.browser.isConnected()) { log("  Chrome was stopped by that"); await A.chrome(`${FAKE} ${flags}`, { clear: false }); await state(); }
    const n = seen.length;
    const r = await A.page.goto("http://10.0.2.2:8099/", { timeout: 15000 }).then((x) => `status ${x.status()}`, (e) => e.message.split("\n")[0]);
    log("  http page on a local address:", r, "| server saw", seen.length - n); log("  screen:", await A.read());
    await open(A); log("  permissions:", await A.page.evaluate(permissions));
    await connect(A, B, "A shows the first code"); await connect(B, A, "B shows the first code");
    log("  permissions after:", await A.page.evaluate(permissions));
    log("  logcat:", await A.sh("logcat -d | grep -i -E 'local.?network|LocalNet|EPERM' | grep -v -i thread | tail -6"));
  } catch (e) { log("  FAILED", String(e.message).slice(0, 500), "| screen:", await A.read()); }
}
const say = async (line) => log(`  $ ${line} -> ${await A.sh(line)}`);
await round("as installed", "");
await round("pm revoke, as a person would switch it off", "", async () => { await say(`pm revoke ${CHROME} ${PERM}`); });
await round("restriction switched on for Chrome, permission as it is", "", async () => { await say(`am compat enable RESTRICT_LOCAL_NETWORK ${CHROME}`); });
await round("restriction on, revoked", "", async () => { await say(`pm clear-permission-flags ${CHROME} ${PERM} revoke-when-requested`); await say(`pm revoke ${CHROME} ${PERM}`); });
await round("restriction on, granted", "", async () => { await say(`pm grant ${CHROME} ${PERM}`); });
await say(`am compat reset RESTRICT_LOCAL_NETWORK ${CHROME}`);
await round("Chrome's own question for each site", "--enable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebRTC");
await A.browser?.close(); await B.browser?.close(); process.exit(0);
