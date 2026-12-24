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
const peer = (id: string, name: string): Peer => ({ id, name, nearby: true, paired: false });
const state = (...devices: ReturnType<typeof device>[]): ServerState => ({
  me: device("me", "My phone"),
  computer: "laptop",
  devices: [device("me", "My phone"), ...devices],
  transfers: [],
  nearby: [],
  saveProblem: null,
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

const pick = (targets: ReturnType<typeof listTargets>, name: string, direct?: boolean) => {
  const target = targets.find((option) => option.name === name);
  if (!target) throw new Error(`${name} is not in the list`);
  return choose(target, direct);
};

test("a chosen peer that goes away stays chosen, and is found when it is back", () => {
  const anna = peer("a", "Anna");
  const before = listTargets(null, [anna, peer("b1", "Bob"), peer("c", "Cem")]);
  const gone = follow(
    follow(pick(before, "Bob"), before).choice,
    listTargets(null, [anna, peer("c", "Cem")]),
  );
  expect(gone.choice.target.name).toBe("Bob");
  expect(gone.ready).toBe(false);
  // Its row stays where it was, so nobody taps the wrong one.
  expect(gone.targets.map(({ name, online }) => [name, online])).toEqual([
    ["Anna", true],
    ["Bob", false],
    ["Cem", true],
  ]);

  const back = follow(gone.choice, listTargets(null, [peer("b2", "Bob"), anna, peer("c", "Cem")]));
  expect(back.ready).toBe(true);
  expect(back.choice.target.peerId).toBe("b2");
  expect(goesDirectly(back.choice)).toBe(true);
  expect(back.targets).toHaveLength(3);
});

test("the way stays direct while the other page is away", () => {
  const devices = state(device("d1", "Ravi"));
  const before = listTargets(devices, [peer("p1", "Ravi")]);
  const away = follow(pick(before, "Ravi", true), listTargets(devices, []));
  expect(away).toMatchObject({ ready: false, choice: { direct: true } });
  const back = follow(away.choice, listTargets(devices, [peer("p2", "Ravi")]));
  expect(back).toMatchObject({ ready: true, choice: { direct: true, target: { peerId: "p2" } } });
});

test("through the computer needs no open page, and never becomes direct", () => {
  const before = listTargets(state(device("d1", "Ravi")), [peer("p1", "Ravi")]);
  const away = follow(pick(before, "Ravi"), listTargets(state(device("d1", "Ravi", false)), []));
  expect(away).toMatchObject({ ready: true, choice: { direct: false } });
});

test("nobody chose the direct way for a device that was tapped before the computer listed it", () => {
  const early = pick(listTargets(state(), [peer("p1", "Ravi")]), "Ravi");
  const listed = follow(early, listTargets(state(device("d1", "Ravi")), [peer("p1", "Ravi")]));
  expect(goesDirectly(early)).toBe(true);
  expect(listed).toMatchObject({ ready: true, choice: { target: { peerId: "p1" } } });
  expect(goesDirectly(listed.choice)).toBe(false);
  expect(listed.targets).toHaveLength(3);
});

test("another device with the same name does not take the place of the chosen one", () => {
  const first = pick(listTargets(null, [peer("p1", "Phone")]), "Phone");
  const both = follow(first, listTargets(null, [peer("p1", "Phone"), peer("p2", "Phone")]));
  const alone = follow(both.choice, listTargets(null, [peer("p2", "Phone")]));
  expect(alone.ready).toBe(false);
  expect(alone.choice.target.peerId).toBe("p1");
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

test("a device that left before the computer listed it is removed until it is listed", () => {
  const early = pick(listTargets(state(), [peer("p1", "Ravi")]), "Ravi");
  expect(follow(early, listTargets(state(), []), true).removed).toBe(true);
  const listed = follow(early, listTargets(state(device("d1", "Ravi", false)), []), true);
  expect(listed).toMatchObject({ removed: false, ready: true, choice: { direct: false } });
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
  const before = listTargets(state(device("d2", "Lavender")), [peer("p1", "Lavender")]);
  rememberChoice(pick(before, "Lavender", true));
  const after = listTargets(state(device("d1", "Crocus"), device("d2", "Renamed")), []);
  expect(rememberedChoice(after)).toMatchObject({ target: { name: "Renamed" }, direct: true });
  // It was forgotten: nobody takes its place.
  expect(rememberedChoice(listTargets(state(device("d1", "Lavender")), []))).toBeUndefined();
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
