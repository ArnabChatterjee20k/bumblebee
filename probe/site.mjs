// Chrome's own question for each site, on both phones.
import { CHROME_FLAGS, Phone, connect, log, open, permissions } from "./lib.mjs";
const phones = [new Phone(process.argv[2]), new Phone(process.argv[3])];
for (const [label, answer] of [["not answered", []], ["Block", [/^Block$/]], ["Allow", [/^Allow$/]]]) {
  log(`\n########## site question on both phones: ${label}`);
  try {
    for (const p of phones) { await p.chrome(`${CHROME_FLAGS} --enable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebRTC`); await open(p); }
    await connect(...phones, "first try", { answer }); await connect(phones[1], phones[0], "the other one first", { answer }); log("  permissions:", await phones[0].page.evaluate(permissions));
    if (answer.length) await connect(...phones, "again");
  } catch (e) { log("  FAILED", String(e.message).slice(0, 400)); }
}
process.exit(0);
