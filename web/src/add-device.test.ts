import { expect, test } from "vitest";
import { newlyPaired as findNew } from "./add-device";
import type { Peer } from "./direct";

const peer = (id: string, name: string, paired: boolean) => ({
  id,
  name,
  paired,
  nearby: !paired,
  device: null,
});

const newlyPaired = (before: Peer[], now: Peer[]) => findNew(before, ["Anna", "Eve"], now);

test("only a device that was not connected before counts as newly connected", () => {
  const before = [peer("1", "Anna", true), peer("2", "Bob", false)];
  expect(newlyPaired(before, before)).toBeUndefined();
  // Anna's phone was locked for a moment.
  expect(newlyPaired(before, [peer("3", "Anna", true)])).toBeUndefined();
  // Eve was away when the code was made.
  expect(newlyPaired(before, [peer("5", "Eve", true)])).toBeUndefined();
  expect(newlyPaired(before, [peer("2", "Bob", true)])?.name).toBe("Bob");
  expect(newlyPaired(before, [...before, peer("4", "Cem", true)])?.name).toBe("Cem");
});
