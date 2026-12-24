import { expect, test } from "vitest";
import { Standstill } from "./standstill";

test("only a longer time without progress while away is told, and only for a while", () => {
  const away = new Standstill();
  away.leave(10, 0);
  away.look(20, 1000);
  away.look(20, 9000);
  away.comeBack(20, 9000);
  expect(away.isRecent(9500)).toBe(true);
  expect(away.isRecent(60_000)).toBe(false);
});

test("what went on while away did not stand still", () => {
  const away = new Standstill();
  away.leave(10, 0);
  away.look(50, 9000);
  away.comeBack(60, 9500);
  expect(away.isRecent(9600)).toBe(false);
});

test("a frozen page does not look, so it also stood still", () => {
  const away = new Standstill();
  away.leave(10, 0);
  away.comeBack(10, 60_000);
  expect(away.isRecent(60_000)).toBe(true);
});
