import { expect, test } from "vitest";
import { guessName } from "./device-name";
import { formatSize, formatTimeLeft, percent } from "./format";
import { SpeedMeter } from "./speed";

test("sizes", () => {
  expect([0, 999, 1000, 1_500_000, 999_900, 20e9].map(formatSize)).toEqual([
    "0 B",
    "999 B",
    "1.0 KB",
    "1.5 MB",
    "1.0 MB",
    "20.0 GB",
  ]);
});

test("time left", () => {
  expect([0.2, 59, 61, 3700].map(formatTimeLeft)).toEqual([
    "1 s left",
    "59 s left",
    "2 min left",
    "1 h 2 min left",
  ]);
});

test("100% only when everything arrived", () => {
  expect(percent(999, 1000)).toBe(99);
  expect(percent(1000, 1000)).toBe(100);
});

test("speed over the last seconds", () => {
  const meter = new SpeedMeter();
  for (let second = 0; second <= 20; second++)
    meter.record(second < 10 ? 0 : (second - 10) * 100, second * 1000);
  expect(meter.bytesPerSecond).toBe(100);
});

test("guesses a name from the browser", () => {
  expect(guessName("Mozilla/5.0 (Linux; Android 10; K) Chrome/140 Mobile Safari", 0)).toBe(
    "Android phone (Aster)",
  );
});
