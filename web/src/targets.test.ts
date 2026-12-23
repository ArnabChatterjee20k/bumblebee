import { expect, test } from "vitest";
import type { ServerState } from "./api";
import type { Peer } from "./direct";
import { defaultTarget, findTarget, listTargets } from "./targets";

const device = (id: string, name: string, online = true) => ({ id, name, owner: false, online });
const peer = (id: string, name: string): Peer => ({ id, name, nearby: true, paired: false });
const state = (...devices: ReturnType<typeof device>[]): ServerState => ({
  me: device("me", "My phone"),
  computer: "laptop",
  devices: [device("me", "My phone"), ...devices],
  transfers: [],
  nearby: [],
});

const summary = (targets: ReturnType<typeof listTargets>) =>
  targets.map(({ name, recipient, peerId }) => [name, recipient !== null, peerId]);

test("a device and a peer with the same name are one choice", () => {
  const targets = listTargets(state(device("d1", "Tablet")), [peer("p1", "Tablet")]);
  expect(summary(targets)).toEqual([
    ["laptop", true, null],
    ["Tablet", true, "p1"],
    ["Everyone", true, null],
  ]);
});

test("when a name occurs twice, devices and peers stay apart", () => {
  const twice = state(device("d1", "Phone"), device("d2", "Phone"));
  expect(summary(listTargets(twice, [peer("p1", "Phone")]))).toEqual([
    ["laptop", true, null],
    ["Phone #D1", true, null],
    ["Phone #D2", true, null],
    ["Phone #P1", false, "p1"],
    ["Everyone", true, null],
  ]);
});

test("the page open on the computer is part of the computer", () => {
  const browser = { ...device("d1", "Browser on laptop"), owner: true };
  expect(summary(listTargets(state(browser), [peer("p1", "Browser on laptop")]))).toEqual([
    ["laptop", true, "p1"],
  ]);
});

test("another tab of this device is not a choice", () => {
  expect(summary(listTargets(state(), [peer("p1", "My phone")]))).toEqual([["laptop", true, null]]);
});

test("a chosen peer is found again after it reconnects", () => {
  const [chosen] = listTargets(null, [peer("p1", "Phone")]);
  const later = listTargets(null, [peer("p0", "Other"), peer("p2", "Phone")]);
  expect(findTarget(later, chosen ?? null)?.peerId).toBe("p2");
});

test("the computer sends to an online device by default, others to the computer", () => {
  const targets = listTargets(state(device("d1", "Old", false), device("d2", "Phone")), []);
  expect(defaultTarget(targets, false)?.name).toBe("laptop");
  expect(defaultTarget(targets, true)?.name).toBe("Phone");
});
