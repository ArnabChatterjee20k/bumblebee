import { PIN } from "../support/test";
import { wait } from "./phone";
import { expect, test } from "./test";

const SILENT =
  "data:video/webm;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAIzEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggEeTbuMU6uEHFO7a1OsggId7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjAuMTYuMTAwV0GNTGF2ZjYwLjE2LjEwMESJiECvQAAAAAAAFlSua8GuAQAAAAAAADjXgQFzxYjU3xQpCVg4KJyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhDuaygDgibCBELqBEJqBAhJUw2f8c3OgY8CAZ8iaRaOHRU5DT0RFUkSHjUxhdmY2MC4xNi4xMDBzc9ZjwItjxYjU3xQpCVg4KGfIoUWjh0VOQ09ERVJEh5RMYXZjNjAuMzEuMTAyIGxpYnZweGfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDQuMDAwMDAwMDAwAB9DtnX554EAo6OBAACAEAIAnQEqEAAQAABHCIWFiJmEiAICAAwNYAD+/6tQgKOZgQPoALEBAAEQEAAYADA/9AwAAAD+/6tQgKOZgQfQALEBAAEQEAAYADA/9AwAAAD+/6tQgKOZgQu4ALEBAAEQEAAYADA/9AwAAAD+/6tQgBxTu2uRu4+zgQC3iveBAfGCAZ/wgQM=";
const SOUND =
  "data:video/webm;base64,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ggb1gAgIrLMOxqOKggcJgAgIrLMOxqOKggcdgAgIrLMOxqOKggcxgAgIrLMOxqOKggdFgAgIrLMOxqOKggdZgAgIrLMOxqOKggdtgAgIrLMOxqOKggeBgAgIrLMOxqOKggeVgAgIrLMOxqOKggepgAgIrLMOxqOKgge9gAgIrLMOxqOKggfRgAgIrLMOxqOZgQfQALEBAAEQEAAYADA/9AwAAAD+/6tQgKOKggflgAgIrLMOxqOKggf5gAgIrLMOxqOKgggNgAgIrLMOxqOKggghgAgIrLMOxqOKggg1gAgIrLMOxqOKgghJgAgIrLMOxqOKgghdgAgIrLMOxqOKgghxgAgIrLMOxqOKggiFgAgIrLMOxqOKggiZgAgIrLMOxqOKggitgAgIrLMOxqOKggjBgAgIrLMOxqOKggjVgAgIrLMOxqOKggjpgAgIrLMOxqOKggj9gAgIrLMOxqOKggkRgAgIrLMOxqOKggklgAgIrLMOxqOKggk5gAgIrLMOxqOKgglNgAgIrLMOxqOKgglhgAgIrLMOxqOKggl1gAgIrLMOxqOKggmJgAgIrLMOxqOKggmdgAgIrLMOxqOKggmxgAgIrLMOxqOKggnFgAgIrLMOxqOKggnZgAgIrLMOxqOKggntgAgIrLMOxqOKggoBgAgIrLMOxqOKggoVgAgIrLMOxqOKggopgAgIrLMOxqOKggo9gAgIrLMOxqOKggpRgAgIrLMOxqOKggplgAgIrLMOxqOKggp5gAgIrLMOxqOKggqNgAgIrLMOxqOKggqhgAgIrLMOxqOKggq1gAgIrLMOxqOKggrJgAgIrLMOxqOKggrdgAgIrLMOxqOKggrxgAgIrLMOxqOKggsFgAgIrLMOxqOKggsZgAgIrLMOxqOKggstgAgIrLMOxqOKggtBgAgIrLMOxqOKggtVgAgIrLMOxqOKggtpgAgIrLMOxqOKggt9gAgIrLMOxqOKgguRgAgIrLMOxqOKggulgAgIrLMOxqOKggu5gAgIrLMOxqOZgQu4ALEBAAEQEAAYADA/9AwAAAD+/6tQgKOKggvNgAgIrLMOxqOKggvhgAgIrLMOxqOKggv1gAgIrLMOxqOKggwJgAgIrLMOxqOKggwdgAgIrLMOxqOKggwxgAgIrLMOxqOKggxFgAgIrLMOxqOKggxZgAgIrLMOxqOKggxtgAgIrLMOxqOKggyBgAgIrLMOxqOKggyVgAgIrLMOxqOKggypgAgIrLMOxqOKggy9gAgIrLMOxqOKggzRgAgIrLMOxqOKggzlgAgIrLMOxqOKggz5gAgIrLMOxqOKgg0NgAgIrLMOxqOKgg0hgAgIrLMOxqOKgg01gAgIrLMOxqOKgg1JgAgIrLMOxqOKgg1dgAgIrLMOxqOKgg1xgAgIrLMOxqOKgg2FgAgIrLMOxqOKgg2ZgAgIrLMOxqOKgg2tgAgIrLMOxqOKgg3BgAgIrLMOxqOKgg3VgAgIrLMOxqOKgg3pgAgIrLMOxqOKgg39gAgIrLMOxqOKgg4RgAgIrLMOxqOKgg4lgAgIrLMOxqOKgg45gAgIrLMOxqOKgg5NgAgIrLMOxqOKgg5hgAgIrLMOxqOKgg51gAgIrLMOxqOKgg6JgAgIrLMOxqOKgg6dgAgIrLMOxqOKgg6xgAgIrLMOxqOKgg7FgAgIrLMOxqOKgg7ZgAgIrLMOxqOKgg7tgAgIrLMOxqOKgg8BgAgIrLMOxqOKgg8VgAgIrLMOxqOKgg8pgAgIrLMOxqOKgg89gAgIrLMOxqOKgg9RgAgIrLMOxqOKgg9lgAgIrLMOxqOKgg95gAgIrLMOxqOKgg+NgAgIrLMOxqCToYqCD6EACAissw7GdaKEAM3+YBxTu2uRu4+zgQC3iveBAfGCAmDwgRA=";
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
    await wait(8000);
    const locks = await bare.shell(
      "dumpsys power | grep -iE 'SCREEN_BRIGHT|mScreenOffTimeoutSetting' || true",
    );
    await wait(35_000);
    const state = await bare.shell("dumpsys power | grep mWakefulness=");
    const audio = await bare.shell("dumpsys audio | grep -iA4 'focus stack' | head -5 || true");
    console.log(
      `RESULT ${way}: ${played} | ${state.trim()} | ${locks.replace(/\s+/g, " ")} | ${audio.replace(/\s+/g, " ")}`,
    );
    await bare.shell("settings put system screen_off_timeout 1800000");
    await bare.wake();
    expect(state).toContain("mWakefulness=");
  });
}
