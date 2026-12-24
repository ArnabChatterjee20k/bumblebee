import { expect, test } from "vitest";
import type { Recipient, ServerState, Transfer } from "./api";
import { downloadedText } from "./downloaded-by";

const devices = ["Riya", "Ravi", "Mia"].map((name) => ({ id: name.toLowerCase(), name }));
const state = { devices } as ServerState;
const text = (recipient: Recipient, downloadedBy?: string[]) =>
  downloadedText({ recipient, downloadedBy } as Transfer, state);

test("the sender reads who has the files", () => {
  const riya: Recipient = { kind: "device", id: "riya" };
  const everyone: Recipient = { kind: "everyone" };
  expect(text(riya)).toBe(null);
  expect(text(riya, [])).toBe(null);
  expect(text(riya, ["riya"])).toBe("Sent. Riya has downloaded it.");
  const others = "Other devices still can, until you remove it.";
  expect(text(everyone, ["ravi"])).toBe(`Sent. Downloaded by Ravi. ${others}`);
  expect(text(everyone, ["ravi", "riya"])).toBe(`Sent. Downloaded by Riya and Ravi. ${others}`);
  expect(text(everyone, ["ravi", "mia", "riya"])).toBe(`Sent. Downloaded by 3 devices. ${others}`);
  // A device that was removed meanwhile has no name any more.
  expect(text(everyone, ["gone"])).toBe(null);
});
