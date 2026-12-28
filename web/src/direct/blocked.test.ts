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
    expect(await findChecks(other)).toMatchObject({ android: expected, isSiteBlocked: false });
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
    expect(await findChecks(null)).toMatchObject({ android: null, isSiteBlocked: expected });
  },
);

const MAC = "Macintosh; Intel Mac OS X 10_15_7";
test.each([
  ["Chrome", MAC, "26.0.0", 0, null, "this"],
  ["Chrome", MAC, "15.0.0", 0, "Mac (Iris)", "both"],
  ["Chrome", MAC, "14.7.0", 0, null, null],
  ["Firefox", MAC, undefined, 0, "Android phone (Iris)", "this"],
  ["Safari", MAC, undefined, 0, null, null],
  ["Chrome", MAC, undefined, 5, null, null],
  ["Chrome", "Windows NT 10.0", undefined, 0, "Mac (Iris)", "other"],
  ["Chrome", "Windows NT 10.0", undefined, 0, "Macy’s phone", null],
  ["Chrome", "Windows NT 10.0", undefined, 0, null, null],
])(
  "%s on %s %s with %i fingers, connecting to %s: the Mac to check is %s",
  async (name, system, version, maxTouchPoints, other, expected) => {
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("navigator", {
      userAgent: `Mozilla/5.0 (${system}) ${name}/1`,
      maxTouchPoints,
      permissions: { query: async () => ({ state: "prompt" }) },
      userAgentData: version && {
        platform: "macOS",
        getHighEntropyValues: async () => ({ platformVersion: version }),
      },
    });
    expect((await findChecks(other)).mac).toBe(expected);
  },
);
