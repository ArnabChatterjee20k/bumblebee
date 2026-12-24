import { expect, test } from "vitest";
import type { ServerState, Transfer } from "./api";
import { arrivingStatus } from "./server-transfers";

test("a transfer that stands still says why", () => {
  const status = (more: Partial<Transfer>, online = true, others: Partial<Transfer>[] = []) => {
    const transfer = { sender: "riya", size: 9, received: 3, sending: false, ...more } as Transfer;
    const devices = [{ id: "riya", name: "Riya’s phone", owner: false, online }];
    const transfers = [transfer, ...others];
    return arrivingStatus(transfer, { devices, transfers } as ServerState);
  };
  expect(status({ sending: true })).toBe("On its way…");
  expect(status({ received: 9 })).toBe("On its way…");
  expect(status({})).toBe("Paused. To go on, continue it on Riya’s phone.");
  expect(status({}, false)).toMatch(/^Riya’s phone is not here right now/);
  // A computer with an older version does not say it.
  expect(status({ sending: undefined })).toBe("On its way…");
  const other = { sender: "riya", complete: false, sending: true };
  expect(status({}, true, [other])).toMatch(/^Waiting. Riya’s phone is sending something else/);
  expect(status({}, true, [{ ...other, sender: "anna" }])).toMatch(/^Paused/);
});
