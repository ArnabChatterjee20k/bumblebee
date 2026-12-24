import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ServerState } from "./api";
import type { Peer } from "./direct";
import {
  choose,
  currentChoice,
  defaultTarget,
  earlierChoice,
  findEarlier,
  foldAway,
  follow,
  goesDirectly,
  listTargets,
  rememberChoice,
} from "./targets";

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
    removeItem: (key: string) => kept.delete(key),
  });
});

afterEach(() => vi.unstubAllGlobals());

const rememberedChoice = (targets: ReturnType<typeof listTargets>) => {
  const earlier = earlierChoice();
  return earlier ? findEarlier(earlier, targets) : undefined;
};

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

const pick = (targets: ReturnType<typeof listTargets>, name: string, direct?: boolean) => {
  const target = targets.find((option) => option.name === name);
  if (!target) throw new Error(`${name} is not in the list`);
  return choose(target, direct);
};

test("a chosen peer that goes away is not chosen any more, and nobody with its name is", () => {
  const anna = peer("a", "Anna");
  const before = listTargets(null, [anna, peer("b1", "Bob")]);
  const chosen = follow(pick(before, "Bob"), before).choice;
  for (const others of [
    [anna],
    [anna, peer("b2", "Bob")], // it, or someone else: nothing shows who
    [peer("a", "Bob")], // Anna was there all along and has a new name
  ]) {
    const now = listTargets(null, others);
    expect(follow(chosen, now)).toMatchObject({ ready: false, removed: true, targets: now });
  }
  // Only this page was away.
  expect(follow(chosen, listTargets(null, []))).toMatchObject({ removed: true });
  expect(follow(chosen, before)).toMatchObject({ ready: true, removed: false });
});

test("the way stays direct while the other page is away", () => {
  const devices = state(device("d1", "Ravi"));
  const before = listTargets(devices, [peer("p1", "Ravi", "d1")]);
  const away = follow(pick(before, "Ravi", true), listTargets(devices, []));
  expect(away).toMatchObject({ ready: false, choice: { direct: true } });
  const back = follow(away.choice, listTargets(devices, [peer("p2", "Ravi", "d1")]));
  expect(back).toMatchObject({ ready: true, choice: { direct: true, target: { peerId: "p2" } } });
});

test("through the computer needs no open page, and never becomes direct", () => {
  const before = listTargets(state(device("d1", "Ravi")), [peer("p1", "Ravi", "d1")]);
  const away = follow(pick(before, "Ravi"), listTargets(state(device("d1", "Ravi", false)), []));
  expect(away).toMatchObject({ ready: true, choice: { direct: false } });
});

test("nobody chose the direct way for a device that was tapped before the computer listed it", () => {
  const peers = [peer("p1", "Ravi", "d1")];
  const early = pick(listTargets(state(), peers), "Ravi");
  const listed = follow(early, listTargets(state(device("d1", "Ravi")), peers));
  expect(goesDirectly(early)).toBe(false);
  expect(listed).toMatchObject({ ready: true, choice: { target: { peerId: "p1" } } });
  expect(goesDirectly(listed.choice)).toBe(false);
  expect(listed.targets).toHaveLength(3);
});

test("another device with the same name does not take the place of the chosen one", () => {
  const first = pick(listTargets(null, [peer("p1", "Phone")]), "Phone");
  const both = follow(first, listTargets(null, [peer("p1", "Phone"), peer("p2", "Phone")]));
  const alone = follow(both.choice, listTargets(null, [peer("p2", "Phone")]));
  expect(alone).toMatchObject({ ready: false, removed: true });
});

test("a device never turns into the computer or everyone with its name", () => {
  for (const name of ["laptop", "Everyone"]) {
    const chosen = pick(listTargets(null, [peer("p1", name)]), name);
    const now = listTargets(state(device("d1", "Ravi")), []);
    expect(follow(chosen, now)).toMatchObject({ ready: false, choice: { target: { name } } });
  }
});

test("a chosen device that was forgotten is removed, and nobody takes its place", () => {
  const chosen = pick(listTargets(state(device("d1", "Ravi")), []), "Ravi");
  for (const others of [state(), state(device("d2", "Ravi"))]) {
    const now = listTargets(others, []);
    const current = currentChoice(chosen, now, now[0]);
    expect(current).toMatchObject({ removed: true, ready: false });
    expect(current?.targets).toEqual(now);
  }
});

test("a device that left before the computer listed it is found again by its id only", () => {
  const early = pick(listTargets(state(), [peer("p1", "Ravi", "d1")]), "Ravi");
  expect(follow(early, listTargets(state(), []))).toMatchObject({ removed: true, ready: false });
  const listed = follow(early, listTargets(state(device("d1", "Ravi", false)), []));
  expect(listed).toMatchObject({ removed: false, ready: true, choice: { direct: false } });
  const namesake = follow(early, listTargets(state(device("d2", "Ravi")), []));
  expect(namesake).toMatchObject({ removed: true, ready: false });
});

test("a device that introduces itself with the name of the chosen one does not get its files", () => {
  const devices = state(device("d1", "Ravi"), device("d2", "Mallory"));
  const mallory = peer("p2", "Mallory", "d2");
  const before = listTargets(devices, [peer("p1", "Ravi", "d1"), mallory]);
  const chosen = follow(pick(before, "Ravi", true), before).choice;
  for (const pages of [[mallory], [{ ...mallory, name: "Ravi" }]]) {
    const away = follow(chosen, listTargets(devices, pages));
    expect(away).toMatchObject({ ready: false, choice: { target: { key: "device:d1" } } });
    expect(away.choice.target.peerId).toBeNull();
  }
});

test("a default that was forgotten makes room for the next default", () => {
  const before = listTargets(state(device("d1", "Ravi")), []);
  const first = currentChoice(null, before, before[1]);
  expect(first?.choice.target.name).toBe("Ravi");
  const now = listTargets(state(device("d2", "Anna")), []);
  const next = currentChoice(first?.choice ?? null, now, now[1]);
  expect(next).toMatchObject({ removed: false, ready: true, choice: { target: { name: "Anna" } } });
});

test("nobody but the computer is ever chosen without asking", () => {
  const targets = listTargets(state(device("d1", "Phone")), []);
  expect(defaultTarget(targets)?.name).toBe("laptop");
  const onComputer = targets.filter(({ kind }) => kind !== "computer");
  expect(defaultTarget(onComputer)).toBeUndefined();
  expect(defaultTarget(listTargets(null, [peer("p1", "Phone")]))).toBeUndefined();
});

test("after a reload the chosen device is chosen again, wherever it is in the list", () => {
  const before = listTargets(state(device("d2", "Lavender")), [peer("p1", "Lavender", "d2")]);
  rememberChoice(pick(before, "Lavender", true));
  const after = listTargets(state(device("d1", "Crocus"), device("d2", "Renamed")), []);
  expect(rememberedChoice(after)).toMatchObject({ target: { name: "Renamed" }, direct: true });
  // It was forgotten: nobody takes its place.
  expect(rememberedChoice(listTargets(state(device("d1", "Lavender")), []))).toBeUndefined();
});

test("a device chosen before the computer listed it is chosen again after a reload", () => {
  rememberChoice(pick(listTargets(state(), [peer("p1", "Ravi", "d1")]), "Ravi"));
  const after = listTargets(state(device("d1", "Ravi")), []);
  expect(rememberedChoice(after)).toMatchObject({ target: { key: "device:d1" } });
});

test("a device chosen through the computer is not found before the computer lists its devices", () => {
  const peers = [peer("p1", "Ravi", "d1")];
  rememberChoice(pick(listTargets(state(device("d1", "Ravi")), peers), "Ravi"));
  // It could only be reached directly, and that is not the way that was chosen.
  expect(rememberedChoice(listTargets(null, peers))).toBeUndefined();
  const listed = rememberedChoice(listTargets(state(device("d1", "Ravi")), peers));
  expect(listed && goesDirectly(listed)).toBe(false);
});

test("a device known by its name only is not chosen again", () => {
  const targets = listTargets(null, [peer("p1", "Phone")]);
  rememberChoice(pick(listTargets(state(device("d1", "Ravi")), []), "Ravi"));
  rememberChoice(pick(targets, "Phone"));
  expect(rememberedChoice(targets)).toBeUndefined();
  expect(earlierChoice()?.name).toBe("Phone");
});

test("devices that are away are folded, except the chosen one", () => {
  const names = (targets: ReturnType<typeof listTargets>) => targets.map(({ name }) => name);
  const anna = device("d1", "Anna");
  const [bob, cem] = [device("d2", "Bob", false), device("d3", "Cem", false)];
  const targets = listTargets(state(anna, bob, cem), []);
  expect(names(foldAway(targets, undefined))).toEqual(["Bob", "Cem"]);
  expect(names(foldAway(targets, "device:d3"))).toEqual(["Bob"]);
  expect(names(foldAway(listTargets(state(anna, bob), []), undefined))).toEqual(["Bob"]);
  // Nobody else is there.
  expect(foldAway(listTargets(state(bob), []), undefined)).toEqual([]);
});
