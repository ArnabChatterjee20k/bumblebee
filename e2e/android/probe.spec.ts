import { createServer } from "node:http";
import { wait } from "./phone";
import { test } from "./test";

test("what Chrome tells about a hotspot", async ({ bare }) => {
  const server = createServer((_, answer) => {
    answer.setHeader("content-type", "text/html");
    answer.end("<!doctype html><title>probe</title>hello");
  });
  await new Promise<void>((done) => server.listen(8123, () => done()));
  await bare.adb("reverse", "tcp:8123", "tcp:8123");
  const say = (title: string, text: string) => console.log(`=== ${title}\n${text}`);
  const shell = async (line: string) =>
    say(line, await bare.shell(`${line} 2>&1`).catch((error) => String(error).slice(0, 1500)));
  const { page } = bare.device;
  await page.goto("http://localhost:8123/");
  const look = (title: string, fresh: boolean) =>
    page
      .evaluate(async (fresh) => {
        let Kind = RTCPeerConnection;
        if (fresh) {
          const frame = document.createElement("iframe");
          document.body.append(frame);
          Kind = (frame.contentWindow as unknown as typeof globalThis).RTCPeerConnection;
        }
        const rtc = new Kind();
        rtc.createDataChannel("a");
        await rtc.setLocalDescription();
        await new Promise((done) => setTimeout(done, 2500));
        const camera = await navigator.permissions.query({ name: "camera" as PermissionName });
        const sdp = rtc.localDescription?.sdp ?? "";
        const found = sdp.split("\r\n").filter((line) => line.startsWith("a=candidate"));
        const stats = [...(await rtc.getStats()).values()].filter(
          (entry) => entry.type === "local-candidate",
        );
        rtc.close();
        return [`camera ${camera.state}`, ...found, JSON.stringify(stats)].join("\n");
      }, fresh)
      .then((text) => say(title, text));
  await shell("dumpsys package com.android.chrome | grep -m1 versionName");
  await shell("ip addr");
  await shell("ip rule");
  await look("no camera", false);
  await page.context().grantPermissions(["camera"], { origin: "http://localhost:8123" });
  await bare.shell("pm grant com.android.chrome android.permission.CAMERA");
  await look("camera, same page", false);
  await look("camera, new frame", true);
  await shell("su 0 id");
  await shell("su 0 ip link add bee0 type dummy");
  await shell("su 0 ip addr add 192.168.43.1/24 dev bee0");
  await shell("su 0 ip link set bee0 up");
  await wait(4000);
  await look("bee0, same page", false);
  await look("bee0, new frame", true);
  await shell("su 0 cmd wifi start-softap bee-hotspot open");
  await wait(8000);
  await shell("ip addr");
  await shell("ip rule");
  await shell("ip route show table all");
  await look("hotspot, same page", false);
  await look("hotspot, new frame", true);
  await bare.shell("am start -a android.settings.SETTINGS");
  await wait(4000);
  await bare.shell(
    "am start -a android.intent.action.MAIN -c android.intent.category.LAUNCHER com.android.chrome",
  );
  await wait(4000);
  await look("after the settings, same page", false);
  await page.reload();
  await look("after a reload", false);
  await shell("cmd wifi help | grep -i -A3 softap");
  await shell("cmd -l | grep -i tether");
  server.close();
});
