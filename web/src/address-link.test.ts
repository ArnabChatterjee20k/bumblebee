import { afterEach, expect, test, vi } from "vitest";
import { linkWithName, pairingLink, takeAddressLink } from "./address-link";

afterEach(() => vi.unstubAllGlobals());

const open = (hash: string) => {
  vi.stubGlobal("location", { hash, pathname: "/" });
  vi.stubGlobal("history", { replaceState: () => {} });
  return takeAddressLink();
};

test("takes the secret out of a link", () => {
  expect(open("#join=ab%2Dc")).toEqual({ kind: "join", secret: "ab-c" });
  expect(open("#other")).toBeNull();
});

test("a damaged link is a link that does not work, not an error", () => {
  expect(open("#join=%")).toEqual({ kind: "join", secret: "%" });
});

test("a name goes along to another computer", () => {
  const { hash } = new URL(linkWithName("http://192.168.1.5:7878", "Zoë’s phone #2"));
  expect(open(hash)).toEqual({ kind: "name", secret: "Zoë’s phone #2" });
});

test("only a code of this very page connects", () => {
  const origin = "http://192.0.2.7:7878";
  expect(pairingLink(`${origin}/#pair=abc`, origin)).toBe("abc");
  expect(pairingLink("http://192.0.2.8:7878/#pair=abc", origin)).toBeNull();
  expect(pairingLink(`${origin}.example/#pair=abc`, origin)).toBeNull();
  expect(pairingLink(origin, origin)).toBeNull();
});
