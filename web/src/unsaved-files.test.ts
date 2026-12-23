import { expect, test } from "vitest";
import type { ServerState, Transfer } from "./api";
import { latest, unsavedText } from "./unsaved-files";

const transfer = (files: number, problems: number) =>
  ({ id: "t", sender: "phone", files, problems, complete: true }) as Transfer;
const state = (id: string, transfers: Transfer[] = []) =>
  ({ me: { id }, computer: "desk", transfers }) as unknown as ServerState;

test("files that could not be saved are never called saved", () => {
  const say = (files: number, problems: number) =>
    unsavedText(transfer(files, problems), state("phone"), null);
  expect(say(5, 0)).toBeNull();
  expect(say(1, 1)).toBe("This file could not be saved on desk. Keep your copy.");
  expect(say(5, 2)).toBe("2 of 5 files could not be saved on desk. Keep your copy.");
  expect(say(5, 5)).toBe("None of the 5 files could be saved on desk. Keep your copy.");
});

test("the owner is told the folder", () => {
  expect(unsavedText(transfer(5, 2), state("pc"), "/home/bee/files")).toBe(
    "2 of 5 files could not be saved in /home/bee/files on desk.",
  );
});

test("a page that sent them hears when it worked later", () => {
  const sent = transfer(5, 2);
  expect(latest(sent, state("phone", [transfer(5, 0)])).problems).toBe(0);
  expect(latest(sent, state("phone")).problems).toBe(2);
});

test("a list from before the end does not hide what could not be saved", () => {
  const before = { ...transfer(5, 0), complete: false };
  expect(latest(transfer(5, 2), state("phone", [before])).problems).toBe(2);
});
