import { expect, test } from "vitest";
import { cleanName, downloadsPlace, freeName } from "./device-name";

test.each([
  ["Mozilla/5.0 (Linux; Android 14) Mobile", "this phone’s Downloads"],
  ["Mozilla/5.0 (Linux; Android 14)", "this tablet’s Downloads"],
  ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)", "Downloads in the Files app"],
  ["Mozilla/5.0 (Windows NT 10.0; Win64)", "this computer’s Downloads"],
])("%s", (userAgent, place) => {
  expect(downloadsPlace(userAgent)).toBe(place);
});

test("a made-up name that is taken changes, a typed one does not", () => {
  const taken = ["Android phone (Aster)", "Android phone (Clover)", "Riya’s phone"];
  expect(freeName("Android phone (Aster)", taken, 0)).toBe("Android phone (Cosmos)");
  expect(freeName("Android phone (Daisy)", taken, 0)).toBe("Android phone (Daisy)");
  expect(freeName("Riya’s phone", taken, 0)).toBe("Riya’s phone");
});

test("a name from a link is cut between characters", () => {
  expect(cleanName(`a${"😀".repeat(50)}`)).toBe(`a${"😀".repeat(39)}`);
  expect(cleanName(" Riya\u0007’s phone\n")).toBe("Riya’s phone");
});
