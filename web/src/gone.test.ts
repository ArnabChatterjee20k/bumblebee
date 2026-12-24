import { expect, test } from "vitest";
import type { ServerState, Transfer } from "./api";
import { goneText, updateGone } from "./gone";

const device = (id: string) => ({ id, name: `${id}’s phone`, owner: false, online: true });
const film = { id: "t1", sender: "omar", label: "film", complete: false } as Transfer;
const state = (transfers: Transfer[], devices = ["maria", "omar"]) =>
  ({ me: device("maria"), devices: devices.map(device), transfers }) as ServerState;
const none = new Set<string>();

test("a transfer that was on its way is remembered when it is gone, also after its sender", () => {
  const gone = [{ transfer: film, sender: "omar’s phone" }];
  expect(updateGone([], state([film]), state([]), none)).toEqual(gone);
  expect(updateGone([], state([film]), state([], ["maria"]), none)).toEqual(gone);
});

test("nothing is said about what was here, was sent or stopped by this page, or before a new pairing", () => {
  const gone = (transfer: Partial<Transfer>, removedHere = none) =>
    updateGone([], state([{ ...film, ...transfer }]), state([]), removedHere);
  expect(gone({ complete: true })).toEqual([]);
  expect(gone({ sender: "maria" })).toEqual([]);
  expect(gone({}, new Set(["t1"]))).toEqual([]);
  const other = { ...state([]), me: device("maria again") };
  expect(updateGone([], state([film]), other, none)).toEqual([]);
});

test("the same sent again takes its place", () => {
  const before = updateGone([], state([film]), state([]), none);
  expect(updateGone(before, state([]), state([]), none)).toEqual(before);
  expect(updateGone(before, state([]), state([{ ...film, id: "t2" }]), none)).toEqual([]);
});

test("one with the same name that came before does not hide it", () => {
  const earlier = { ...film, id: "t0", complete: true };
  const gone = updateGone([], state([earlier, film]), state([earlier]), none);
  expect(gone).toHaveLength(1);
  expect(updateGone(gone, state([earlier]), state([earlier]), none)).toEqual(gone);
});

test("the words are true whether all, some or nothing of it had arrived", () => {
  const text = (kind: "computer" | "everyone", saveDir: string | null) =>
    goneText({ transfer: { ...film, recipient: { kind } }, sender: "Omar" }, "office-pc", saveDir);
  expect(text("everyone", null)).toBe(
    "No longer on its way. If you still need it, ask Omar to send it again.",
  );
  expect(text("computer", "/home/ana/Bumblebee")).toBe(
    "No longer on its way. If anything was saved, it’s in /home/ana/Bumblebee. If something is missing, ask Omar to send it again.",
  );
  expect(text("computer", null)).toContain("it’s in the save folder on office-pc.");
});

test("only the newest are kept", () => {
  let gone = updateGone([], null, state([]), none);
  for (let i = 0; i < 60; i++) {
    const next = { ...film, id: `t${i}`, label: `film ${i}` };
    gone = updateGone(gone, state([next]), state([]), none);
  }
  expect(gone).toHaveLength(50);
  expect(gone[0]?.transfer.id).toBe("t59");
});

test("another save folder has another list, so nothing is said about the first one", () => {
  const inFolder = (saveFolder: string, transfers: Transfer[]) => ({
    ...state(transfers),
    saveFolder,
  });
  const other = inFolder("Other", []);
  expect(updateGone([], inFolder("Photos", [film]), other, none)).toEqual([]);
  // Nor when it is back, whatever was there meanwhile.
  expect(updateGone([], inFolder("Other", [film]), inFolder("Photos", []), none)).toEqual([]);
});
