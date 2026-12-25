import { afterEach, expect, test, vi } from "vitest";
import { findChecks } from "./blocked";

afterEach(() => vi.unstubAllGlobals());

/** Without a version it is a browser that doesn't tell more than its name. */
function browser(system: string, version?: string, state = "prompt", isSecure = true) {
  vi.stubGlobal("isSecureContext", isSecure);
  vi.stubGlobal("navigator", {
    userAgent: `Mozilla/5.0 (${system}; K)`,
    permissions: { query: async () => ({ state }) },
    userAgentData: version && {
      platform: system,
      getHighEntropyValues: async () => ({ platformVersion: version }),
    },
  });
}

test.each([
  ["Android", "16.0.0", null, null],
  ["Android", "17.0.0", null, "both"],
  ["Android", "18.1.0", "Anna’s phone", "both"],
  ["Android", undefined, null, "both"],
  ["Android", "17.0.0", "Windows PC (Iris)", "this"],
  ["Windows", "15.0.0", "Android phone (Iris)", "other"],
  ["Windows", "15.0.0", "Anna’s phone", "none"],
  ["Windows", "15.0.0", null, "none"],
  ["Windows", "15.0.0", "Mac (Iris)", null],
  ["Macintosh", undefined, "iPhone (Iris)", null],
])(
  "on %s %s, connecting to %s, Android's permission is to be checked on: %s",
  async (system, version, other, expected) => {
    browser(system, version);
    expect(await findChecks(other)).toEqual({ android: expected, isSiteBlocked: false });
  },
);

test.each([
  ["denied", true, true],
  ["denied", false, false],
  ["prompt", true, false],
  ["granted", true, false],
])(
  "the browser says %s, secure page %s: the site is blocked: %s",
  async (state, isSecure, expected) => {
    browser("Android", "16.0.0", state, isSecure);
    expect(await findChecks(null)).toEqual({ android: null, isSiteBlocked: expected });
  },
);
