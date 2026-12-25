import { expect, test } from "vitest";
import { describeFiles } from "./choose-recipient";
import { pairingLink } from "./other-device";

test("only a code of this very page connects", () => {
  const origin = "http://192.0.2.7:7878";
  expect(pairingLink(`${origin}/#pair=abc`, origin)).toBe("abc");
  expect(pairingLink("http://192.0.2.8:7878/#pair=abc", origin)).toBeNull();
  expect(pairingLink(`${origin}.example/#pair=abc`, origin)).toBeNull();
  expect(pairingLink(origin, origin)).toBeNull();
});

test("the chosen files are named before they are sent", () => {
  const file = (path: string) => ({ path, file: new File([new Uint8Array(1000)], "x") });
  expect(describeFiles([file("beach.jpg")])).toBe("beach.jpg, 1.0 KB");
  expect(describeFiles([file("a.jpg"), file("b.jpg")])).toBe("2 files, 2.0 KB");
  expect(describeFiles([file("Goa trip/a.jpg")])).toBe("Goa trip, 1 file, 1.0 KB");
});
