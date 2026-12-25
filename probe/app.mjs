// Android's permission, with a Chrome that is made for Android 17.
import { CHROME, CHROME_FLAGS, Phone, connect, log, open, permissions, serve, wait } from "./lib.mjs";
const [A, B] = [new Phone(process.argv[2]), new Phone(process.argv[3])]; const where = process.argv[4];
const PERM = "android.permission.ACCESS_LOCAL_NETWORK"; await serve(8099).catch(() => {});
const uid = (await A.sh(`pm list packages -U ${CHROME}`)).match(/uid:(\d+)/)[1];
const state = async (p) => `${await p.sh(`dumpsys package ${CHROME} | grep -m1 'LOCAL_NETWORK: granted'`)} | bpf ${(await p.sh(`dumpsys connectivity trafficcontroller | grep '^ *${uid} PERM'`)).trim()}`;
async function round(label, a, b, options = {}, flags = "") {
  log(`\n########## ${where}: ${label}`);
  try {
    for (const [p, how] of [[A, a], [B, b]]) {
      await p.chrome(`${CHROME_FLAGS} ${flags}`);
      if (how) { await p.sh(`pm ${how} ${CHROME} ${PERM}`); await wait(1000); await p.chrome(`${CHROME_FLAGS} ${flags}`, { clear: false }); }
      log("  ", p === A ? "A" : "B", await state(p));
    }
    if (where === "wifi") {
      const r = await A.page.goto("http://10.0.2.2:8099/", { timeout: 15000 }).then((x) => `status ${x.status()}`, (e) => e.message.split("\n")[0]);
      log("  http page on a local address:", r); log("  screen:", await A.read());
      if (options.answer) for (const re of options.answer) log("  tapped", await A.tap(re));
    }
    await open(A); await open(B); log("  permissions:", await A.page.evaluate(permissions));
    await connect(A, B, "A first", options); await connect(B, A, "B first", options);
    log("  A now", await state(A)); log("  permissions after:", await A.page.evaluate(permissions));
  } catch (e) { log("  FAILED", String(e.message).slice(0, 400), "| screen:", await A.read()); }
}
if (where === "wifi") { await round("as after an update, nobody answers", null, null); }
await round("granted on both", "grant", "grant");
await round("off on A, on on B", "revoke", "grant");
await round("on on A, off on B", "grant", "revoke");
await round("off on both", "revoke", "revoke");
await round("off on both, camera not allowed", "revoke", "revoke", { cameras: [false, false] });
if (where === "wifi") await round("off on A, person allows what is asked", "revoke", "grant", { answer: [/^(Allow|Continue)$/, /^Allow/] });
process.exit(0);
