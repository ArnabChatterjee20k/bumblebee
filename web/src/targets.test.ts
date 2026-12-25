import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ServerState } from "./api";
import type { Peer } from "./direct";
import { foldAway, keepPlaces, listTargets, namedTarget, rememberWay, wayBefore } from "./targets";

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
    removeItem: (key: string) => kept.delete(key),
  });
});

afterEach(() => vi.unstubAllGlobals());

const device = (id: string, name: string, online = true) => ({ id, name, owner: false, online });
const peer = (id: string, name: string, device: string | null = null): Peer => ({
  id,
  name,
  device,
  nearby: true,
  paired: false,
});
const state = (...devices: ReturnType<typeof device>[]): ServerState => ({
  me: device("me", "My phone"),
  computer: "laptop",
  saveFolder: "files",
  devices: [device("me", "My phone"), ...devices],
  transfers: [],
  nearby: [],
  saveProblem: null,
});

const summary = (targets: ReturnType<typeof listTargets>) =>
  targets.map(({ name, recipient, peerId }) => [name, recipient !== null, peerId]);

test("a device with several tabs is one choice, and files go to the tab in use", () => {
  const tabs = [peer("p2", "Tablet", "d1"), peer("p1", "Tablet", "d1")];
  expect(summary(listTargets(state(device("d1", "Tablet")), tabs))).toEqual([
    ["laptop", true, null],
    ["Tablet", true, "p2"],
    ["Everyone", true, null],
  ]);
  expect(summary(listTargets(null, tabs))).toEqual([["Tablet", false, "p2"]]);
});

test("devices with the same name have the number they show themselves", () => {
  const twice = state(device("d1", "Phone"), device("d2", "Phone"));
  expect(summary(listTargets(twice, [peer("p1", "Phone", "d2")]))).toEqual([
    ["laptop", true, null],
    ["Phone #D1", true, null],
    ["Phone #D2", true, "p1"],
    ["Everyone", true, null],
  ]);
});

test("the page open on the computer is part of the computer", () => {
  const browser = { ...device("d1", "Browser on laptop"), owner: true };
  const open = [peer("p1", "Browser on laptop", "d1")];
  expect(summary(listTargets(state(browser), open))).toEqual([["laptop", true, "p1"]]);
});

test("a device that just opened its page is there before the computer lists it", () => {
  const tabs = [peer("p2", "Tablet", "d1"), peer("p1", "Tablet", "d1")];
  expect(summary(listTargets(state(), tabs))).toEqual([
    ["laptop", true, null],
    ["Tablet", true, "p2"],
    ["Everyone", true, null],
  ]);
  const twins = listTargets(state(device("d2", "Tablet")), tabs);
  expect(twins.map(({ name }) => name)).toEqual(["laptop", "Tablet #D1", "Tablet #D2", "Everyone"]);
});

test("another tab of this device is not a choice", () => {
  const tab = [peer("p1", "My phone", "me")];
  expect(summary(listTargets(state(), tab))).toEqual([["laptop", true, null]]);
});

const rowsOf = (rows: ReturnType<typeof keepPlaces>) =>
  rows.map(({ target, isGone }) => [target.name, isGone]);

test("no row of the open list moves, so that a tap never sends to someone else", () => {
  const [ravi, zoe] = [device("d2", "Ravi"), device("d3", "Zoe")];
  const before = keepPlaces([], listTargets(state(ravi, zoe), []));
  const now = keepPlaces(before, listTargets(state(device("d1", "Anna"), zoe), []));
  expect(rowsOf(now)).toEqual([
    ["laptop", false],
    ["Ravi", true],
    ["Zoe", false],
    ["Everyone", false],
    ["Anna", false],
  ]);
  const back = keepPlaces(now, listTargets(state(device("d2", "Renamed"), zoe), []));
  expect(rowsOf(back)[1]).toEqual(["Renamed", false]);
  expect(rowsOf(back)[4]).toEqual(["Anna", true]);
});

test("another device with the name of one that left does not take its row", () => {
  const before = keepPlaces([], listTargets(null, [peer("b1", "Bob")]));
  const now = keepPlaces(before, listTargets(null, [peer("b2", "Bob")]));
  expect(now.map(({ target, isGone }) => [target.peerId, isGone])).toEqual([
    ["b1", true],
    ["b2", false],
  ]);
});

test("only the computer, or a device connected by hand, is named without asking", () => {
  const phone = listTargets(null, [peer("p1", "Phone")]);
  const alone = listTargets(state(), []);
  expect(namedTarget(alone, false)?.name).toBe("laptop");
  expect(namedTarget(listTargets(state(device("d1", "Ravi")), []), false)).toBeUndefined();
  expect(namedTarget(phone, true)?.name).toBe("Phone");
  // Found on the same network, so nobody here chose it.
  expect(namedTarget(phone, false)).toBeUndefined();
  expect(namedTarget([...phone, ...phone], true)).toBeUndefined();
  expect(namedTarget([], true)).toBeUndefined();
  rememberWay(true);
  expect(namedTarget(alone, false)).toBeUndefined();
});

test("the direct way is remembered in this tab, and is not the first one", () => {
  expect(wayBefore()).toBe(false);
  rememberWay(true);
  expect(wayBefore()).toBe(true);
  rememberWay(false);
  expect(wayBefore()).toBe(false);
});

test("devices that are away are folded", () => {
  const names = (targets: ReturnType<typeof listTargets>) => targets.map(({ name }) => name);
  const anna = device("d1", "Anna");
  const [bob, cem] = [device("d2", "Bob", false), device("d3", "Cem", false)];
  expect(names(foldAway(listTargets(state(anna, bob, cem), [])))).toEqual(["Bob", "Cem"]);
  expect(names(foldAway(listTargets(state(anna, bob), [])))).toEqual(["Bob"]);
  // Nobody else is there.
  expect(foldAway(listTargets(state(bob), []))).toEqual([]);
});
