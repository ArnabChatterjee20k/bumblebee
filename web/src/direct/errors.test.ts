import { runInNewContext } from "node:vm";
import { expect, test } from "vitest";
import { errorText } from "../ui";
import { isError } from "./errors";

test("an error of another frame keeps its message", () => {
  const error = runInNewContext('new TypeError("No folder.")');
  expect(error).not.toBeInstanceOf(Error);
  expect(errorText(error)).toBe("No folder.");
});

test("what the browser says itself becomes a plain sentence, whichever frame it comes from", () => {
  const text = "The browser could not do this. Try again.";
  const technical = "Failed to execute 'setLocalDescription' on 'RTCPeerConnection'";
  expect(errorText(new DOMException(technical, "OperationError"))).toBe(text);
  for (const kind of ["DOMException", "QuotaExceededError", "RTCError"]) {
    const other = runInNewContext("({ message: 'x', [Symbol.toStringTag]: kind })", { kind });
    expect(errorText(other)).toBe(text);
  }
});

test("other things that are thrown have no message for people", () => {
  for (const thing of [undefined, null, "text", { message: "no error" }]) {
    expect(isError(thing)).toBe(false);
    expect(errorText(thing)).toBe("Something went wrong.");
  }
});
