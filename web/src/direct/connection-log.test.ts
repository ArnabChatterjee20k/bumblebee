import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { describeTries, kindOfAddress, logTry, seemApart, wasUnanswered } from "./connection-log";

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-25T10:00:00") });
  vi.stubGlobal("navigator", {
    userAgent: "A browser",
    connection: { type: "cellular" },
    permissions: {
      query: async ({ name }: { name: string }) => {
        if (name !== "camera") throw new TypeError("unknown");
        return { state: "granted" };
      },
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const sdp = (...addresses: string[]) =>
  [
    "a=ice-ufrag:SECRET",
    ...addresses.map((address, i) => `a=candidate:${i} 1 udp 21 ${address} 5000 typ host`),
  ].join("\r\n");

class FakeConnection extends EventTarget {
  connectionState = "new";
  local = { sdp: sdp("192.168.43.1", "2001:db8:1:2::5") };
  remote: { sdp: string } | null = { sdp: sdp("192.168.43.77", "0f0f0f0f-aaaa.local") };
  get localDescription() {
    return this.unlessClosed(this.local);
  }
  get remoteDescription() {
    return this.unlessClosed(this.remote);
  }
  /** As in Firefox. */
  private unlessClosed<T>(description: T): T {
    if (this.connectionState === "closed") throw new Error("Peer connection is closed");
    return description;
  }
  stats = new Map<string, object>([
    ["a", { address: "192.168.43.1", networkType: "wifi" }],
    ["b", { address: "192.168.43.77" }],
    [
      "pair",
      {
        id: "pair",
        type: "candidate-pair",
        localCandidateId: "a",
        remoteCandidateId: "b",
        state: "in-progress",
        requestsSent: 14,
        responsesReceived: 0,
        requestsReceived: 3,
      },
    ],
  ]);
  getStats = async () => this.stats;
  turn(state: string) {
    this.connectionState = state;
    this.dispatchEvent(new Event("connectionstatechange"));
  }
}

test("a failed try says how far it got, without a whole address", async () => {
  const rtc = new FakeConnection();
  const note = logTry("With codes", rtc as unknown as RTCPeerConnection);
  await vi.advanceTimersByTimeAsync(2100);
  note("made its code");
  rtc.turn("connecting");
  await vi.advanceTimersByTimeAsync(1000);
  rtc.stats.clear(); // as the browser does with pairs that failed
  await vi.advanceTimersByTimeAsync(1000);
  rtc.connectionState = "closed";
  const text = await describeTries();
  expect(text).toContain("Internet: cellular\ncamera granted");
  expect(text).toContain(`1. With codes, 10:00:00
2.1 s made its code, 2.1 s connecting
Here: private 192.168.…, public v6
There: private 192.168.… (same network as here), hidden
private 192.168.… (wifi) → private 192.168.…: in-progress, asked 14, answered 0, was asked 3`);
  expect(text).not.toMatch(/43\.|db8|0f0f|SECRET/);
});

test.each([
  ["refuses", () => Promise.reject(new Error("no"))],
  [
    "throws",
    () => {
      throw new Error("no");
    },
  ],
  ["never answers", () => new Promise<never>(() => {})],
])("a browser that %s still gives the times and addresses", async (_, answer) => {
  const rtc = new FakeConnection();
  rtc.getStats = answer;
  Object.assign(navigator, {
    userAgentData: { getHighEntropyValues: answer },
    permissions: { query: answer },
  });
  logTry("For files", rtc as unknown as RTCPeerConnection)("gave up");
  const describing = describeTries();
  await vi.advanceTimersByTimeAsync(4000);
  const text = await describing;
  expect(text).toContain("A browser\nInternet: cellular\nPermissions: unknown");
  expect(text).toContain("For files, 10:00:00\n0.0 s gave up\nHere: private 192.168.…, public v6");
});

test.each([
  ["10.1.2.3", "private 10.…"],
  ["172.20.10.2", "private 172.…"],
  ["100.72.1.1", "mobile 100.…"],
  ["192.0.0.4", "mobile 192.0.0.…"],
  ["8.8.4.4", "public v4"],
  ["fd00::1", "private v6"],
])("%s is %s", (address, kind) => {
  expect(kindOfAddress(address)).toBe(kind);
});

test("silence is told apart from a device that was heard or never known", async () => {
  const follow = async (rtc: FakeConnection) => {
    logTry("With codes", rtc as unknown as RTCPeerConnection);
    await vi.advanceTimersByTimeAsync(1000);
    return wasUnanswered();
  };
  const heard = new FakeConnection();
  expect(await follow(heard)).toBe(false);
  const silent = new FakeConnection();
  Object.assign(silent.stats.get("pair") as object, { requestsReceived: 0 });
  expect(await follow(silent)).toBe(true);
  silent.turn("closed");
  expect(wasUnanswered()).toBe(true);
  const open = new FakeConnection();
  open.stats.clear();
  expect(await follow(open)).toBe(true);
  open.turn("connected");
  expect(wasUnanswered()).toBe(false);
  const alone = Object.assign(new FakeConnection(), { remote: null });
  expect(await follow(alone)).toBe(false);
});

test.each([
  ["the same network", ["192.168.43.1"], ["192.168.43.77"], false],
  ["a home with more than 256 addresses", ["192.168.4.30"], ["192.168.7.12"], false],
  ["two networks", ["192.168.0.5"], ["192.168.43.77"], true],
  ["one of two addresses fits", ["10.81.2.3", "192.168.43.1"], ["192.168.43.77"], false],
  ["one tells only its mobile address", ["100.70.1.23"], ["192.168.43.77"], false],
  ["the same the other way round", ["192.168.43.77"], ["192.0.0.4"], false],
  ["one hides its address", ["192.168.0.5"], ["0f0f0f0f-aaaa.local"], false],
  ["addresses of different kinds", ["192.168.0.5"], ["2001:db8:1:2::5"], false],
  ["the other one told none", ["192.168.0.5"], [], false],
])("%s: %s and %s seem apart: %s", (_, here, there, expected) => {
  const rtc = new FakeConnection();
  rtc.local = { sdp: sdp(...here) };
  rtc.remote = { sdp: sdp(...there) };
  logTry("With codes", rtc as unknown as RTCPeerConnection)("gave up");
  expect(seemApart()).toBe(expected);
});

test.each([
  ["cellular", false],
  ["vpn", false],
  ["wifi", true],
])("an own address of the kind %s can seem apart: %s", async (networkType, expected) => {
  const rtc = new FakeConnection();
  rtc.local = { sdp: sdp("10.81.2.3") };
  rtc.stats.set("a", { type: "local-candidate", address: "10.81.2.3", networkType });
  logTry("With codes", rtc as unknown as RTCPeerConnection);
  await vi.advanceTimersByTimeAsync(1000);
  expect(seemApart()).toBe(expected);
});
