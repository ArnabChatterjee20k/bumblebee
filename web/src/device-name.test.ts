import { expect, test } from "vitest";
import { cleanName, downloadsPlace, freeName, mayAskToKeep } from "./device-name";

test.each([
  ["Mozilla/5.0 (Linux; Android 14) Mobile", "this phone’s Downloads"],
  ["Mozilla/5.0 (Linux; Android 14)", "this tablet’s Downloads"],
  ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)", "Downloads in the Files app"],
  ["Mozilla/5.0 (Windows NT 10.0; Win64)", "this computer’s Downloads"],
  ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "this computer’s Downloads"],
])("%s", (userAgent, place) => {
  expect(downloadsPlace(userAgent, 0)).toBe(place);
});

test("an iPad says it is a Mac, but no Mac has a touch screen", () => {
  const userAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)";
  expect(downloadsPlace(userAgent, 5)).toBe("Downloads in the Files app");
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

test("over http, Chrome may ask about everything that isn't a picture, a video or music", () => {
  const chrome = "Mozilla/5.0 (Linux; Android 14) Chrome/149.0 Mobile Safari/537.36";
  expect(mayAskToKeep("Goa trip.zip", chrome, false)).toBe(true);
  expect(mayAskToKeep("film.MP4", chrome, false)).toBe(false);
  expect(mayAskToKeep("Goa trip.zip", chrome, true)).toBe(false);
  expect(mayAskToKeep("Goa trip.zip", "Mozilla/5.0 (Android 14) Firefox/140.0", false)).toBe(false);
});
