import { expect, test } from "vitest";
import { cleanName, downloadsPlace } from "./device-name";

test.each([
  ["Mozilla/5.0 (Linux; Android 14) Mobile", "this phone’s Downloads"],
  ["Mozilla/5.0 (Linux; Android 14)", "this tablet’s Downloads"],
  ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)", "Downloads in the Files app"],
  ["Mozilla/5.0 (Windows NT 10.0; Win64)", "this computer’s Downloads"],
])("%s", (userAgent, place) => {
  expect(downloadsPlace(userAgent)).toBe(place);
});

test("a name from a link is cut between characters", () => {
  expect(cleanName(`a${"😀".repeat(50)}`)).toBe(`a${"😀".repeat(39)}`);
  expect(cleanName(" Riya\u0007’s phone\n")).toBe("Riya’s phone");
});
