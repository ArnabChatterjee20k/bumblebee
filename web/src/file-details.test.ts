import { afterEach, expect, test, vi } from "vitest";
import { detailsOf } from "./file-details";

afterEach(() => {
  vi.useRealTimers();
});

/** As in Chrome when nobody knows when it was changed. */
function undated(): File {
  const file = new File(["12345"], "beach.jpg");
  Object.defineProperty(file, "lastModified", { get: () => Date.now() });
  return file;
}

test("a file with a date keeps it", () => {
  const file = new File(["12345"], "beach.jpg", { lastModified: 1_700_000_000_000 });
  expect(detailsOf({ path: "Goa/beach.jpg", file })).toEqual({
    path: "Goa/beach.jpg",
    size: 5,
    modified: 1_700_000_000_000,
  });
});

test("a file without a date is the same one whenever it is looked at or chosen again", () => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  const file = undated();
  const first = detailsOf({ path: "beach.jpg", file });
  expect(first.modified).toBe(0);
  vi.advanceTimersByTime(5000);
  expect(detailsOf({ path: "beach.jpg", file })).toEqual(first);
  expect(detailsOf({ path: "beach.jpg", file: undated() })).toEqual(first);
});

test("a file is only read once", () => {
  const file = new File(["12345"], "beach.jpg");
  let reads = 0;
  Object.defineProperty(file, "lastModified", { get: () => ++reads });
  expect(detailsOf({ path: "a", file })).toMatchObject({ path: "a", modified: 1 });
  expect(detailsOf({ path: "b", file })).toMatchObject({ path: "b", modified: 1 });
});
