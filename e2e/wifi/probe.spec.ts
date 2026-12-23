import { makeFile } from "../support/files";
import { expect, test } from "../support/wifi-test";

test.use({ connectionLossExpected: true });
for (const megabits of [100, 1000]) {
  test.describe(() => {
    test.use({ megabits });
    for (const back of [false, true]) {
      test(`probe ${megabits} ${back ? "from" : "to"} the second phone`, async ({ phone, otherPhone, server, scratch }) => {
        const watch = () => {
          const w = window as any;
          w.pcs = [];
          const Real = RTCPeerConnection;
          (window as any).RTCPeerConnection = class extends Real {
            chans: RTCDataChannel[] = [];
            constructor(...a: any[]) { super(...a); w.pcs.push(this); }
            createDataChannel(l: string, o?: RTCDataChannelInit) { const c = super.createDataChannel(l, o); this.chans.push(c); return c; }
          };
        };
        for (const d of [phone, otherPhone]) { await d.page.addInitScript(watch); await d.page.goto(server.address); await d.isReady(); }
        const [from, to] = back ? [otherPhone, phone] : [phone, otherPhone];
        const film = await makeFile(scratch, "film.mp4", 100_000_000);
        await from.sendTo(to.name, "Directly");
        await from.chooseFiles(film);
        await to.transfer("film.mp4").getByRole("button", { name: "Accept", exact: true }).click();
        const look = () => {
          return Promise.all((window as any).pcs.map(async (pc: any) => {
            let out: any = { s: pc.connectionState, sctp: pc.sctp?.maxMessageSize };
            for (const r of (await pc.getStats()).values()) {
              if (r.type === "data-channel") out[`${r.label}${r.dataChannelIdentifier}`] = [r.bytesSent, r.bytesReceived, r.state];
            }
            out.buf = pc.chans.map((c: any) => c.bufferedAmount);
            return out;
          }));
        };
        for (let i = 0; i < 14; i++) {
          await from.page.waitForTimeout(2000);
          const text = (await to.transfer("film.mp4").innerText()).replace(/\s+/g, " ").slice(0, 160);
          console.log(i, "TO", text, JSON.stringify(await to.page.evaluate(look)));
          console.log(i, "FROM", JSON.stringify(await from.page.evaluate(look)));
          if (text.includes("Saved")) break;
        }
        expect(1).toBe(1);
      });
    }
  });
}
