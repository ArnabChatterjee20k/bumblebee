import { expect, test } from "vitest";
import type { DirectTransfer, StoredFiles } from "./direct";
import { directStatus, othersHolding } from "./direct-transfers";

const lost: DirectTransfer = {
  id: "1",
  direction: "send",
  peer: { id: "p", name: "Pixel" },
  label: "trip",
  files: 1,
  size: 10,
  transferred: 5,
  speed: 0,
  status: "reconnecting",
  checkNumber: null,
  numberMissing: false,
  message: null,
  unreached: false,
  savedTo: null,
  lacksSpace: false,
  held: 0,
};

test("a cancelled one says what is kept", () => {
  const cancelled: DirectTransfer = { ...lost, direction: "receive", status: "cancelled" };
  expect(directStatus(cancelled)).toBe("Cancelled");
  expect(directStatus({ ...cancelled, held: 5 })).toMatch(/Pixel can send the same files again/);
});

test("the space that other transfers take is offered, never that of running ones", () => {
  const full: DirectTransfer = { ...lost, id: "2", direction: "receive", status: "failed" };
  const done: DirectTransfer = { ...full, id: "3", status: "done", held: 7, label: "film" };
  const stored = { id: "4", label: "old", bytes: 9 } as StoredFiles;
  const state = { transfers: [full, { ...lost, held: 0 }, done], stored: [stored] };
  expect(othersHolding(state, full)).toEqual([
    { id: "3", label: "film", bytes: 7, isStored: false },
    { id: "4", label: "old", bytes: 9, isStored: true },
  ]);
});

test("a lost connection says what can help, when that is known", () => {
  expect(directStatus(lost)).toBe("Connection lost. Trying again…");
  const message = "Still looking for Pixel. If it doesn't come back, reload the page there.";
  expect(directStatus({ ...lost, message })).toBe(message);
});
