import type { Page } from "@playwright/test";
import { CHUNK, makeFile } from "../support/files";
import { PIN } from "../support/test";
import { wait } from "./phone";
import { expect, test } from "./test";

function collect() {
  const all: RTCPeerConnection[] = [];
  Object.assign(window, { all });
  window.RTCPeerConnection = class extends RTCPeerConnection {
    constructor(config?: RTCConfiguration) {
      super(config);
      all.push(this);
    }
  };
}

/** For each connection: state, bytes on its data channel and on the wire, round trip. */
const look = (page: Page) =>
  page.evaluate(async () => {
    const all = (window as unknown as { all: RTCPeerConnection[] }).all;
    const lanes = await Promise.all(
      all.map(async (rtc) => {
        let text = rtc.connectionState as string;
        for (const s of (await rtc.getStats()).values()) {
          if (s.type === "data-channel" && s.label === "data")
            text += ` data ${s.bytesSent}/${s.bytesReceived} msgs ${s.messagesSent}/${s.messagesReceived}`;
          if (s.type === "candidate-pair" && s.nominated)
            text += ` wire ${s.bytesSent}/${s.bytesReceived} rtt ${s.currentRoundTripTime}`;
        }
        return text;
      }),
    );
    return lanes.join(" | ");
  });

test("start: again and again", async ({ bare, server, newDevice, scratch }) => {
  test.setTimeout(45 * 60_000);
  await bare.device.page.addInitScript(collect);
  await bare.pair(server.address, PIN);
  const laptop = await newDevice("computer", "Ravi’s laptop");
  await laptop.page.addInitScript(collect);
  await laptop.pair(server.address, PIN);
  await laptop.sendTo("Anna’s phone", "Directly");
  for (let turn = 1; turn <= 30; turn++) {
    const slept = turn % 3 === 0;
    if (slept) {
      await bare.shell("input keyevent KEYCODE_SLEEP");
      await wait(20_000);
      await bare.wake();
      await bare.device.isReady();
    }
    await Promise.all([laptop.page.reload(), bare.device.page.reload()]);
    await Promise.all([laptop.isReady(), bare.device.isReady()]);
    await laptop.sendTo("Anna’s phone", "Directly");
    await laptop.stallDirectAfter(3.5 * CHUNK);
    const name = `film ${turn}.mp4`;
    await laptop.chooseFiles(await makeFile(scratch, name, 10 * CHUNK));
    const card = bare.device.transfer(name);
    await card.getByRole("button", { name: "Accept", exact: true }).click();
    const began = Date.now();
    const seen: string[] = [];
    let percent = 0;
    while (percent !== 30 && Date.now() - began < 90_000) {
      percent = await bare.device.progress(name).catch(() => -1);
      const time = Date.now() - began;
      if (seen.length < 12 || time > seen.length * 1000) {
        seen.push(
          `  ${time} ms ${percent}%\n    laptop ${await look(laptop.page)}\n    phone  ${await look(bare.device.page)}`,
        );
      }
      await wait(200);
    }
    const took = Date.now() - began;
    console.log(`RESULT ${turn}${slept ? " slept" : ""}: ${percent}% after ${took} ms`);
    if (took > 8000) {
      console.log(seen.join("\n"));
      console.log(await card.innerText(), "\n", await laptop.transfer(name).innerText());
    } else console.log(seen.at(-1));
    await laptop.transfer(name).getByRole("button", { name: "Cancel" }).click();
    await laptop.page
      .getByRole("button", { name: /^(Yes|Stop|Cancel)/ })
      .last()
      .click({ timeout: 2000 })
      .catch(() => {});
  }
  expect(bare.problems).toBeDefined();
});
