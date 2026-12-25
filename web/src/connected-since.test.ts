import { expect, test } from "vitest";
import { connectedSince } from "./connected-since";
import type { DirectTransfer } from "./direct";

test("only one other device of the same name is suggested for files that were not sent", () => {
  const kept = { unsent: "silent", peer: { id: "hand-1", name: "Phone" } } as DirectTransfer;
  const [first, second, third] = ["hand-1", "hand-2", "hand-3"].map((id) => ({
    id,
    name: "Phone",
  }));
  if (!first || !second || !third) throw new Error();
  expect(connectedSince(kept, [second, { id: "hand-4", name: "Laptop" }])).toBe("hand-2");
  expect(connectedSince(kept, [second, third])).toBeUndefined();
  expect(connectedSince(kept, [first])).toBeUndefined();
  expect(connectedSince({ ...kept, unsent: null }, [second])).toBeUndefined();
});
