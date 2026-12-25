import { afterEach, expect, test, vi } from "vitest";
import { findBlocks } from "./blocked";

afterEach(() => vi.unstubAllGlobals());

function browser(platform: string | null, version?: string, state = "prompt", isSecure = true) {
  vi.stubGlobal("isSecureContext", isSecure);
  vi.stubGlobal("navigator", {
    permissions: { query: async () => ({ state }) },
    userAgentData: platform && {
      platform,
      getHighEntropyValues: async () => ({ platformVersion: version }),
    },
  });
}

test.each([
  ["Android", "16.0.0", false],
  ["Android", "17.0.0", true],
  ["Android", "18.1.0", true],
  ["Android", "", true],
  ["Windows", "15.0.0", true], // the other device may be the phone
  [null, undefined, true],
])("on %s %s Android's permission is worth a look: %s", async (platform, version, expected) => {
  browser(platform, version);
  expect(await findBlocks()).toEqual({ byAndroid: expected, bySite: false });
});

test.each([
  ["denied", true, true],
  ["denied", false, false],
  ["prompt", true, false],
  ["granted", true, false],
])(
  "the site is blocked when the browser says %s, secure page %s: %s",
  async (state, isSecure, expected) => {
    browser("Android", "16.0.0", state, isSecure);
    expect(await findBlocks()).toEqual({ byAndroid: false, bySite: expected });
  },
);

test("a browser that knows neither question gets the general advice", async () => {
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("navigator", {});
  expect(await findBlocks()).toEqual({ byAndroid: true, bySite: false });
});
