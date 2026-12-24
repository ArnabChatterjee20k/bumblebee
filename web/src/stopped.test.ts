import { expect, test } from "vitest";
import type { ServerState, Transfer } from "./api";
import { updateStopped } from "./stopped";

const device = (id: string) => ({ id, name: `${id}’s phone`, owner: false, online: true });
const film = { id: "t1", sender: "omar", label: "film", complete: false } as Transfer;
const state = (transfers: Transfer[], devices = ["maria", "omar"]) =>
  ({ me: device("maria"), devices: devices.map(device), transfers }) as ServerState;
const none = new Set<string>();

test("a transfer that was on its way and is gone was stopped", () => {
  const [stopped] = updateStopped([], state([film]), state([]), none, true);
  expect(stopped).toEqual({
    transfer: film,
    sender: "omar’s phone",
    senderIsGone: false,
    isCertain: true,
  });
  const [removed] = updateStopped([], state([film]), state([], ["maria"]), none, true);
  expect(removed?.senderIsGone).toBe(true);
});

test("nothing is said about what was here, was sent or stopped by this page, or before a new pairing", () => {
  const stopped = (transfer: Partial<Transfer>, removedHere = none) =>
    updateStopped([], state([{ ...film, ...transfer }]), state([]), removedHere, true);
  expect(stopped({ complete: true })).toEqual([]);
  expect(stopped({ sender: "maria" })).toEqual([]);
  expect(stopped({}, new Set(["t1"]))).toEqual([]);
  const other = { ...state([]), me: device("maria again") };
  expect(updateStopped([], state([film]), other, none, true)).toEqual([]);
});

test("the same sent again takes its place", () => {
  const before = updateStopped([], state([film]), state([]), none, true);
  expect(updateStopped(before, state([]), state([]), none, true)).toEqual(before);
  expect(updateStopped(before, state([]), state([{ ...film, id: "t2" }]), none, true)).toEqual([]);
});

test("one with the same name that came before does not hide it", () => {
  const earlier = { ...film, id: "t0", complete: true };
  const stopped = updateStopped([], state([earlier, film]), state([earlier]), none, true);
  expect(stopped).toHaveLength(1);
  expect(updateStopped(stopped, state([earlier]), state([earlier]), none, true)).toEqual(stopped);
});
