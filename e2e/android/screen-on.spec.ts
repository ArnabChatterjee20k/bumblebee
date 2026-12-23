import { PIN } from "../support/test";
import { wait } from "./phone";
import { expect, test } from "./test";

const SILENT = "/silent.webm";
const SOUND = "/sound.webm";
const TINY = "position:fixed;bottom:0;left:0;width:1px;height:1px;";
const FULL = "position:fixed;inset:0;width:100vw;height:100vh;object-fit:fill;pointer-events:none;";

const WAYS: Record<string, { src: string; muted: boolean; style: string } | null> = {
  nothing: null,
  "silent, tiny": { src: SILENT, muted: true, style: TINY },
  "silent, whole page, nearly invisible": {
    src: SILENT,
    muted: true,
    style: `${FULL}opacity:0.01;z-index:9`,
  },
  "silent, whole page, invisible": {
    src: SILENT,
    muted: true,
    style: `${FULL}opacity:0;z-index:9`,
  },
  "silent, whole page, behind": { src: SILENT, muted: true, style: `${FULL}z-index:-1` },
  "with a silent sound track, tiny": { src: SOUND, muted: false, style: TINY },
  "with a muted sound track, tiny": { src: SOUND, muted: true, style: TINY },
};

for (const [way, video] of Object.entries(WAYS)) {
  test(`does the screen stay on: ${way}`, async ({ bare, server }) => {
    await bare.pair(server.address, PIN);
    await bare.shell("settings put system screen_off_timeout 15000");
    await bare.wake();
    const played = video
      ? await bare.device.page.evaluate(async ({ src, muted, style }) => {
          const element = document.createElement("video");
          Object.assign(element, { src, muted, loop: true, playsInline: true });
          element.style.cssText = style;
          document.body.append(element);
          return element.play().then(() => "plays", String);
        }, video)
      : "";
    // Being connected could keep the page and the screen on.
    await bare.disconnect();
    await wait(8000);
    const locks = await bare.shell(
      "dumpsys power | grep -E 'Wake Locks|SCREEN_BRIGHT|PARTIAL|DRAW|mStayOn|TimeoutSetting|mHolding|Suspend' || true",
    );
    const window = await bare.shell(
      "dumpsys window | grep -iE 'KEEP_SCREEN_ON|mHoldScreen' | head -5 || true",
    );
    await wait(35_000);
    const state = await bare.shell("dumpsys power | grep mWakefulness=");
    const audio = await bare.shell("dumpsys audio | grep -iA4 'focus stack' | head -5 || true");
    console.log(`RESULT ${way}: ${played} | ${state}\n${locks}\nWINDOW ${window}\nAUDIO ${audio}`);
    await bare.shell("settings put system screen_off_timeout 1800000");
    await bare.wake();
    expect(state).toContain("mWakefulness=");
  });
}
