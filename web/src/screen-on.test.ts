import { expect, test } from "vitest";
import { Motion } from "./screen-on";

test("the screen may turn off after two minutes without progress, until something moves", () => {
  const motion = new Motion(10, 0);
  expect(motion.look(20, 60_000)).toBe(true);
  expect(motion.look(20, 179_000)).toBe(true);
  expect(motion.look(20, 181_000)).toBe(false);
  // What was on its way when the connection broke is taken back.
  expect(motion.look(15, 182_000)).toBe(false);
  expect(motion.look(16, 183_000)).toBe(true);
});
