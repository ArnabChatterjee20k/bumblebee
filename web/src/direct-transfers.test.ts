import { expect, test } from "vitest";
import type { DirectTransfer } from "./direct";
import { directStatus } from "./direct-transfers";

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
};

test("a lost connection says what can help, when that is known", () => {
  expect(directStatus(lost)).toBe("Connection lost. Trying again…");
  const message = "Still looking for Pixel. If it doesn't come back, reload the page there.";
  expect(directStatus({ ...lost, message })).toBe(message);
});
