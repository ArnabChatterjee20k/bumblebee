import { expect, test } from "vitest";
import type { DirectTransfer, StoredFiles } from "./direct";
import { deletedText, directStatus, othersHolding } from "./direct-transfers";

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
  unsent: null,
  savedTo: null,
  lacksSpace: false,
  shortBy: 0,
  held: 0,
  arrivedFrom: null,
  isForgotten: false,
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

test("says that files can be sent again only when that is true", () => {
  const failed: DirectTransfer = { ...lost, status: "failed", shortBy: 9_000_000 };
  expect(deletedText(failed, 4_000_000, "free")).toMatch(/needs 5.0 MB more/);
  expect(deletedText(failed, 9_000_000, "awaited")).toMatch(/needs a moment/);
  expect(deletedText(failed, 9_000_000, "free")).toMatch(/Pixel can send these files again now/);
  expect(deletedText(failed, 9_000_000, "unknown")).toBe("Deleted. Pixel can try again.");
});

test("a lost connection says what can help, when that is known", () => {
  expect(directStatus(lost)).toBe("Connection lost. Trying again…");
  const message = "Still looking for Pixel. If it doesn't come back, reload the page there.";
  expect(directStatus({ ...lost, message })).toBe(message);
});

test("the sender isn't told to wait for an accept while the other device makes space", () => {
  const message = "Pixel waits until its browser has freed some space.";
  expect(directStatus({ ...lost, status: "waiting" })).toBe("Waiting for Pixel to accept");
  expect(directStatus({ ...lost, status: "waiting", message })).toBe(message);
});

test("one that may not be needed says so instead of urging, only while it waits", () => {
  const arrivedFrom = { id: "q", name: "Pixel #20F9" };
  const old: DirectTransfer = { ...lost, direction: "receive", message: "Connect!", arrivedFrom };
  expect(directStatus(old)).toMatch(/have arrived from a device called Pixel #20F9.*tap Cancel/);
  expect(directStatus({ ...old, status: "active", message: null })).toMatch(/^Receiving/);
});
