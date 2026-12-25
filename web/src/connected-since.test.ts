import { expect, test } from "vitest";
import { connectedSince } from "./connected-since";
import type { DirectTransfer, Peer } from "./direct";

const phone = (id: string, couldBe: string[]): Peer => ({
  ...{ id, name: "Phone", device: null, nearby: true, paired: false },
  couldBe,
});

test("files that were not sent are only offered to a device that came after theirs was lost", () => {
  const kept = { unsent: "silent", peer: { id: "lost", name: "Phone" } } as DirectTransfer;
  const [came, alsoCame] = [phone("b", ["lost"]), phone("c", ["lost"])];
  const wasThere = phone("d", []);
  expect(connectedSince(kept, [wasThere])).toBeUndefined();
  expect(connectedSince(kept, [wasThere, came])).toBe(came);
  expect(connectedSince(kept, [came, alsoCame])).toBeUndefined();
  expect(connectedSince(kept, [came, phone("lost", [])])).toBeUndefined();
  expect(connectedSince({ ...kept, unsent: null }, [came])).toBeUndefined();
});
