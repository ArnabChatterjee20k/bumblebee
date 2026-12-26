import { expect, test } from "vitest";
import { ControlReader, checkMissing, encodeControl, type Offer } from "./messages";

const offer: Offer = {
  type: "offer",
  device: "a".repeat(32),
  transfer: "b".repeat(64),
  label: "x",
  files: [{ path: "a/b", size: 3, modified: 4 }],
};

const read = (message: object) => new ControlReader().read(JSON.stringify(message));

test("long messages travel in parts of at most 64 KiB", () => {
  const files = Array.from({ length: 5000 }, (_, i) => ({
    path: `\u0001🐝${i}`,
    size: i,
    modified: 0,
  }));
  const parts = encodeControl({ ...offer, files });
  expect(parts.length).toBeGreaterThan(5);
  expect(Math.max(...parts.map((part) => Buffer.byteLength(part)))).toBeLessThanOrEqual(65_536);
  const reader = new ControlReader();
  const results = parts.map((part) => reader.read(part));
  expect(results.slice(0, -1).every((result) => result === null)).toBe(true);
  expect(results.at(-1)).toEqual({ ...offer, files });
});

test.each<[string, object]>([
  ["no files", { ...offer, files: [] }],
  ["a path that climbs out", { ...offer, files: [{ path: "../a", size: 1, modified: 0 }] }],
  ["an absolute path", { ...offer, files: [{ path: "/a", size: 1, modified: 0 }] }],
  ["a negative size", { ...offer, files: [{ path: "a", size: -1, modified: 0 }] }],
  [
    "a size that is too big to count",
    { ...offer, files: [{ path: "a", size: 1e300, modified: 0 }] },
  ],
  ["a file that is null", { ...offer, files: [null] }],
  ["a bad device id", { ...offer, device: "../../x" }],
  ["an unknown type", { type: "toString" }],
  ["a list", [1]],
  ["a stored count that is no number", { type: "stored", bytes: "1" }],
])("refuses an offer with %s", (_, message) => {
  expect(() => read(message)).toThrow(/unexpected/);
});

test("numbers that come with a cancel are taken only when they can be right", () => {
  const cancel = { type: "cancel", reason: "full" };
  expect(read({ ...cancel, needed: 5, space: 0 })).toEqual({ ...cancel, needed: 5, space: 0 });
  expect(read({ ...cancel, needed: -5, space: "<b>" })).toEqual(cancel);
});

test("refuses endless parts", () => {
  const reader = new ControlReader();
  const text = "x".repeat(16 * 1024 * 1024);
  const part = JSON.stringify({ type: "part", id: 0, last: false, text });
  reader.read(part);
  reader.read(part);
  expect(() => reader.read(part)).toThrow();
});

test("the missing chunks must exist and be named once", () => {
  const { files } = offer;
  expect(() => checkMissing([[0, [0]]], files)).not.toThrow();
  expect(() => checkMissing([[0, [0, 0]]], files)).toThrow();
  expect(() => checkMissing([[0, [1]]], files)).toThrow();
  expect(() => checkMissing([[1, [0]]], files)).toThrow();
  expect(() =>
    checkMissing(
      [
        [0, [0]],
        [0, [0]],
      ],
      files,
    ),
  ).toThrow();
});
