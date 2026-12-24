import { expect, test } from "vitest";
import type { Recipient, ServerState, Transfer } from "./api";
import { downloadedText } from "./downloaded-by";

const devices = ["Riya", "Ravi", "Mia"].map((name) => ({ id: name.toLowerCase(), name }));
const state = { devices } as ServerState;
const text = (recipient: Recipient, downloadedBy?: string[]) =>
  downloadedText({ recipient, downloadedBy } as Transfer, state);

test("the sender reads where the files arrived", () => {
  const riya: Recipient = { kind: "device", id: "riya" };
  const everyone: Recipient = { kind: "everyone" };
  expect(text(riya)).toBe(null);
  expect(text(riya, [])).toBe(null);
  expect(text(riya, ["riya"])).toBe("Sent. Everything arrived at Riya.");
  const others = "Other devices can still download it, until you remove it.";
  expect(text(everyone, ["ravi"])).toBe(`Sent. Everything arrived at Ravi. ${others}`);
  expect(text(everyone, ["ravi", "riya"])).toBe(
    `Sent. Everything arrived at Riya and Ravi. ${others}`,
  );
  expect(text(everyone, ["ravi", "mia", "riya"])).toBe(
    `Sent. Everything arrived at 3 devices. ${others}`,
  );
  expect(text({ kind: "computer" }, ["riya"])).toBe(null);
  // A device that was removed meanwhile has no name any more.
  expect(text(everyone, ["gone"])).toBe(null);
});
