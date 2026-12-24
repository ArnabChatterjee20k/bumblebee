import { expect, test } from "vitest";
import { cleanName, downloadsPlace, freeName, rightAnswer, shortKeepHint } from "./device-name";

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

test("the page names the answers to what Chrome may ask, and only then", () => {
  const phone = "Mozilla/5.0 (Linux; Android 14) Chrome/149.0 Mobile Safari/537.36";
  const pc = "Mozilla/5.0 (Windows NT 10.0; Win64) Chrome/149.0 Safari/537.36";
  const firefox = "Mozilla/5.0 (Android 14) Firefox/140.0";
  // On Android it asks about any file whose name is there already.
  expect(rightAnswer(["film.MP4"], phone, false)).toBe("“Download”");
  expect(rightAnswer(["film.MP4", "game.apk"], phone, false)).toBe(
    "“Keep”, “Download” or “Download anyway”",
  );
  expect(rightAnswer(["film.MP4"], pc, false)).toBe(null);
  expect(rightAnswer(["Goa trip.zip"], pc, false)).toBe("“Keep”");
  expect(rightAnswer(["Goa trip.zip"], pc, true)).toBe(null);
  expect(rightAnswer(["Goa trip.zip"], firefox, false)).toBe(null);
});

test("a file on its way says in short what to choose", () => {
  const phone = "Mozilla/5.0 (Linux; Android 14) Chrome/149.0 Mobile Safari/537.36";
  const hint = (label: string, files = 1, isSecure = false) =>
    shortKeepHint({ label, files }, phone, isSecure);
  expect(hint("game.apk")).toBe("If the browser asks, choose “Keep” or “Download”.");
  expect(hint("Goa trip", 3)).toBe("If the browser asks, choose “Keep” or “Download”.");
  expect(hint("film.mp4")).toBe("If the browser asks, choose “Download”.");
  expect(shortKeepHint({ label: "film.mp4", files: 1 }, "Firefox/140.0", false)).toBe(null);
});
