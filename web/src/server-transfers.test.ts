import { expect, test } from "vitest";
import type { ServerState, Transfer } from "./api";
import { howChosen } from "./files";
import { arrivingStatus, sameNames } from "./server-transfers";

const chosen = (...paths: string[]) => howChosen(paths.map((path) => ({ path })));

test("only what came from the buttons can be chosen with them again", () => {
  expect(chosen("a.txt", "b.txt")).toBe("files");
  expect(chosen("trip/a.txt", "trip/days/b.txt")).toBe("folder");
  expect(chosen("one/a.txt", "two/a.txt")).toBe("mixed");
  expect(chosen("one/a.txt", "b.txt")).toBe("mixed");
});

test("the same files are recognised after they changed", () => {
  const same = (paths: string[], stored: string[]) =>
    sameNames(
      paths.map((path) => ({ path, file: new File([], path) })),
      stored.map((path, index) => ({ index, path, size: 1, complete: false })),
    );
  expect(same(["b.txt", "a.txt"], ["a.txt", "b.txt"])).toBe(true);
  expect(same(["what?.txt"], ["what_.txt"])).toBe(true);
  expect(same(["trip/new.txt", "trip/a.txt"], ["trip/a.txt"])).toBe(true);
  expect(same(["c.txt"], ["a.txt"])).toBe(false);
  expect(same(["other/a.txt"], ["trip/a.txt"])).toBe(false);
});

test("a transfer that stands still says why", () => {
  const status = (more: Partial<Transfer>, online = true) => {
    const transfer = { sender: "riya", size: 9, received: 3, sending: false, ...more } as Transfer;
    const devices = [{ id: "riya", name: "Riya’s phone", owner: false, online }];
    return arrivingStatus(transfer, { devices } as ServerState);
  };
  expect(status({ sending: true })).toBe("On its way…");
  expect(status({ received: 9 })).toBe("On its way…");
  expect(status({})).toBe("Paused. To go on, continue it on Riya’s phone.");
  expect(status({}, false)).toMatch(/^Riya’s phone is not here right now/);
  expect(status({ sender: "gone" })).toMatch(/was removed/);
});
