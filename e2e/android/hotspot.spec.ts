import { createServer } from "node:http";
import { wait } from "./phone";
import { test } from "./test";

test("timeline", async ({ bare }) => {
  test.setTimeout(240_000);
  const server = createServer((_, answer) => {
    answer.setHeader("content-type", "text/html");
    answer.end("<!doctype html><title>probe</title>hello");
  });
  await new Promise<void>((done) => server.listen(8123, () => done()));
  await bare.adb("reverse", "tcp:8123", "tcp:8123");
  await bare.shell("pm grant com.android.chrome android.permission.CAMERA");
  const began = Date.now();
  const say = (title: string, text: string) =>
    console.log(`=== ${((Date.now() - began) / 1000).toFixed(1)} ${title}: ${text}`);
  const shell = async (line: string) =>
    say(line, await bare.shell(`${line} 2>&1`).catch((error) => String(error).slice(0, 1500)));
  const { page } = bare.device;
  await page.context().grantPermissions(["camera"], { origin: "http://localhost:8123" });
  await page.goto("http://localhost:8123/");
  const look = async (title: string) => {
    const [text, address, agents] = await Promise.all([
      page.evaluate(async () => {
        const rtc = new RTCPeerConnection();
        rtc.createDataChannel("a");
        await rtc.setLocalDescription();
        await new Promise((done) => setTimeout(done, 700));
        const sdp = rtc.localDescription?.sdp ?? "";
        rtc.close();
        const { type } = (navigator as unknown as { connection: { type: string } }).connection;
        return `${type} ${[...sdp.matchAll(/ udp \d+ (\S+)/g)].map(([, a]) => a).join(" ")}`;
      }),
      bare.shell("ip -4 -o addr | grep -v ' lo ' | awk '{print $2, $4}' | tr '\\n' ' '"),
      bare.shell(
        "dumpsys connectivity | grep -o 'NetworkAgentInfo{network{[0-9]*}.*ni{[^,]*' | cut -c1-90 | tr '\\n' '|'",
      ),
    ]);
    say(title, `${text} || ${address} || ${agents}`);
  };
  const follow = async (title: string, times: number) => {
    for (let i = 0; i < times; i++) {
      await look(title);
      await wait(700);
    }
  };
  await look("start");
  await bare.shell("svc wifi disable");
  await follow("wifi off", 6);
  await bare.shell("su 0 cmd wifi start-softap bee-hotspot open");
  await follow("hotspot on", 14);
  await bare.shell("su 0 cmd wifi stop-softap");
  await follow("hotspot off", 6);
  await bare.shell("su 0 cmd wifi start-softap bee-hotspot open");
  await follow("hotspot on again", 14);
  await shell("su 0 cmd wifi stop-softap");
  await shell("svc wifi enable");
  await shell("dumpsys connectivity | grep -i 'default network\\|Active default'");
  server.close();
});
