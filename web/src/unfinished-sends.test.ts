import { expect, test } from "vitest";
import { listTargets } from "./targets";
import { findReceiver, isSameSend, type UnfinishedSend } from "./unfinished-sends";

const send = (more: Partial<UnfinishedSend> = {}): UnfinishedSend => ({
  ...{ id: "1", to: "Maria", label: "a.txt", files: 1, size: 5, chosenAs: "files" },
  ...more,
});

test("the same files to a namesake are another transfer", () => {
  expect(isSameSend(send({ key: "device:1" }), send({ id: "2", key: "device:1" }))).toBe(true);
  expect(isSameSend(send({ key: "device:1" }), send({ key: "device:2" }))).toBe(false);
  expect(isSameSend(send(), send({ id: "2" }))).toBe(true);
  expect(isSameSend(send(), send({ to: "Anna" }))).toBe(false);
  // Chosen by hand while the computer could not say who it is.
  expect(isSameSend(send({ key: "device:1" }), send())).toBe(true);
  expect(isSameSend(send({ key: "device:1" }), send({ to: "Anna" }))).toBe(false);
  expect(isSameSend(send(), send({ key: "device:1" }))).toBe(false);
});

test("a device that is only known by its name is never found again", () => {
  const targets = listTargets(null, [
    { id: "p1", name: "Maria", nearby: true, paired: false, device: null },
  ]);
  expect(findReceiver(send(), targets)).toBeUndefined();
  expect(findReceiver(send({ key: "device:1" }), targets)).toBeUndefined();
});
