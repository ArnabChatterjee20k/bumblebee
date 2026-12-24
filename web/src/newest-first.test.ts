import { expect, test } from "vitest";
import { newestFirst } from "./newest-first";

const items = (...created: [string, number][]) =>
  created.map(([key, created]) => ({ key, created }));

test("after a reload the newest is first", () => {
  expect(newestFirst([], items(["a", 1], ["c", 3], ["b", 2]))).toEqual(["c", "b", "a"]);
});

test("what arrives later goes above what was sent earlier, and the rest stays", () => {
  const sent = newestFirst([], items(["old", 1], ["sent", Number.MAX_VALUE]));
  const now = items(["sent", Number.MAX_VALUE], ["old", 1], ["arrived", 2]);
  expect(newestFirst(sent, now)).toEqual(["arrived", "sent", "old"]);
  expect(newestFirst(["arrived", "sent", "old"], items(["old", 1]))).toEqual(["old"]);
});
