import { expect, test } from "vitest";
import { cleanName } from "./device-name";

test("a name from a link is cut between characters", () => {
  expect(cleanName(`a${"😀".repeat(50)}`)).toBe(`a${"😀".repeat(39)}`);
  expect(cleanName(" Riya\u0007’s phone\n")).toBe("Riya’s phone");
});
