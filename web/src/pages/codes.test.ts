import { expect, test } from "vitest";
import { type Code, CodeError, MAX_CANDIDATES, MAX_TEXT, readCode, writeCode } from "./codes";
import { fromSdp, toSdp } from "./sdp";

const NAME = "9ba405a0-75cd-4e5d-a9fb-646c795c037b.local";

const code = (changes: Partial<Code> = {}): Code => ({
  kind: "offer",
  id: "0123456789ab",
  user: "AR/2",
  password: "Xzt5KUdO/GmbsmvsY9nxsw4c",
  fingerprint: Uint8Array.from({ length: 32 }, (_, i) => i * 8),
  candidates: [{ address: NAME, port: 43445 }],
  ...changes,
});

/** The bytes of a code, changed. */
function changed(text: string, change: (bytes: number[]) => number[]): string {
  const bytes = [...atob(text.replace(/-/g, "+").replace(/_/g, "/"))].map((c) => c.charCodeAt(0));
  return btoa(String.fromCharCode(...change(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

test("a code says the same when it is read", () => {
  const all = [
    code(),
    code({ kind: "answer" }),
    // As Firefox makes them.
    code({ user: "0a1b2c3d", password: "0123456789abcdef0123456789abcdef" }),
    code({
      candidates: [
        { address: "192.168.1.20", port: 50000 },
        { address: "2001:0db8:0000:0000:0000:0000:0000:0001", port: 1 },
        { address: NAME, port: 65535 },
      ],
    }),
  ];
  for (const one of all) expect(readCode(writeCode(one))).toEqual(one);
});

test("a code is short enough for a QR code that phones read easily", () => {
  expect(writeCode(code()).length).toBeLessThanOrEqual(110);
  const [candidate] = code().candidates;
  const longest = code({
    user: "a".repeat(63),
    password: "b".repeat(63),
    candidates: Array(MAX_CANDIDATES).fill(candidate),
  });
  expect(writeCode(longest).length).toBeLessThanOrEqual(MAX_TEXT);
});

test("a code that was cut off or made longer is refused, wherever that is", () => {
  const text = writeCode(code({ candidates: [...code().candidates, ...code().candidates] }));
  for (let end = 0; end < text.length; end++) {
    expect(() => readCode(text.slice(0, end))).toThrow(CodeError);
  }
  expect(() => readCode(`${text}A`)).toThrow(CodeError);
  expect(() => readCode(changed(text, (bytes) => [...bytes, 0]))).toThrow(CodeError);
  expect(() => readCode(text.repeat(1000))).toThrow(CodeError);
});

test("foreign and invented codes are refused", () => {
  const refused = (change: (bytes: number[]) => void) => {
    const text = changed(writeCode(code()), (bytes) => {
      change(bytes);
      return bytes;
    });
    expect(() => readCode(text)).toThrow(CodeError);
  };
  for (const text of ["", "https://example.com/", "WIFI:S:home;T:WPA;P:x;;", "गोवा", "a\nb"]) {
    expect(() => readCode(text)).toThrow(CodeError);
  }
  refused((bytes) => {
    bytes[0] = 0x20; // another version
  });
  refused((bytes) => {
    bytes[0] = 0x12; // neither the first nor the second
  });
  refused((bytes) => {
    bytes[7] = 200; // a secret longer than allowed
  });
  const count = 1 + 6 + 1 + 3 + 1 + 18 + 32;
  refused((bytes) => {
    bytes[count] = 0;
  });
  refused((bytes) => {
    bytes[count] = 255;
  });
  refused((bytes) => {
    bytes[count + 1] = 9; // an unknown kind of address
  });
  refused((bytes) => {
    bytes.fill(0, -2); // port 0
  });
});

test("a code may come without an address, because one of the two devices is enough", () => {
  const without = code({ candidates: [] });
  expect(readCode(writeCode(without))).toEqual(without);
});

test("addresses that are nobody else's device are refused", () => {
  for (const address of ["169.254.7.7", "127.0.0.1", "0.0.0.0", "224.0.0.251", "255.255.255.255"]) {
    const text = writeCode(code({ candidates: [{ address, port: 9 }] }));
    expect(() => readCode(text)).toThrow(CodeError);
  }
  for (const address of ["::1", "ff02::fb", "fe80::1", "::ffff:127.0.0.1"]) {
    expect(() => readCode(writeCode(code({ candidates: [{ address, port: 9 }] })))).toThrow();
  }
});

const CHROME = [
  "v=0",
  "o=- 4 2 IN IP4 127.0.0.1",
  "s=-",
  "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
  `a=candidate:1 1 udp 2113937151 ${NAME} 43445 typ host generation 0 network-cost 999`,
  "a=candidate:2 1 tcp 1518214911 192.168.1.20 9 typ host tcptype active",
  "a=candidate:3 1 udp 2113939711 2001:db8::1 50000 typ host",
  "a=candidate:4 1 udp 2122260223 127.0.0.1 50001 typ host",
  "a=candidate:5 1 udp 1677729535 203.0.113.7 50002 typ srflx raddr 0.0.0.0 rport 0",
  "a=ice-ufrag:AR/2",
  "a=ice-pwd:Xzt5KUdO/GmbsmvsY9nxsw4c",
  `a=fingerprint:sha-256 ${Array(32).fill("AB").join(":")}`,
  "a=setup:actpass",
  "",
].join("\r\n");

test("only what the other device needs is taken from the browser's description", () => {
  expect(fromSdp(CHROME)).toEqual({
    user: "AR/2",
    password: "Xzt5KUdO/GmbsmvsY9nxsw4c",
    fingerprint: new Uint8Array(32).fill(0xab),
    candidates: [
      { address: "2001:db8::1", port: 50000 },
      { address: NAME, port: 43445 },
    ],
  });
});

test("the description for the browser says what the code says", () => {
  const read = readCode(writeCode({ ...code(), ...fromSdp(CHROME), kind: "answer" }));
  const sdp = toSdp(read);
  expect(fromSdp(sdp)).toEqual({
    ...fromSdp(CHROME),
    candidates: [
      { address: "2001:0db8:0000:0000:0000:0000:0000:0001", port: 50000 },
      { address: NAME, port: 43445 },
    ],
  });
  // The first device starts, so that other pages with its code can't come in between.
  expect(sdp).toContain("a=setup:passive\r\n");
  expect(toSdp({ ...read, kind: "offer" })).toContain("a=setup:active\r\n");
});
