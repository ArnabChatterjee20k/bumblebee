import { type Candidate, type Code, CodeError, isUsable, MAX_CANDIDATES } from "./codes";

const line = (sdp: string, name: string) =>
  new RegExp(`^a=${name}:(.+)$`, "m").exec(sdp)?.[1]?.trim() ?? "";

/** Takes what the other device needs from the description that this browser made. */
export function fromSdp(sdp: string): Omit<Code, "kind" | "id"> {
  const [method, hex = ""] = line(sdp, "fingerprint").split(" ");
  const fingerprint = Uint8Array.from(hex.split(":"), (byte) => Number.parseInt(byte, 16));
  if (method?.toLowerCase() !== "sha-256" || fingerprint.length !== 32) {
    throw new CodeError("This browser can’t make a code. Use another one.");
  }
  return {
    user: line(sdp, "ice-ufrag"),
    password: line(sdp, "ice-pwd"),
    fingerprint,
    candidates: candidatesIn(sdp),
  };
}

export function candidatesIn(sdp: string): Candidate[] {
  const all = [...sdp.matchAll(/^a=candidate:(.+)$/gm)].map(([, text = ""]) => text.split(" "));
  return (
    all
      .filter(([, part, protocol, , address = "", , , type]) => {
        return (
          part === "1" && protocol?.toLowerCase() === "udp" && type === "host" && isUsable(address)
        );
      })
      // What the browser prefers comes first.
      .sort(([, , , a], [, , , b]) => Number(b) - Number(a))
      .map(([, , , , address = "", port]) => ({ address, port: Number(port) }))
      .slice(0, MAX_CANDIDATES)
  );
}

/** A description for the browser, made of checked fields only. */
export function toSdp({ kind, user, password, fingerprint, candidates }: Code): string {
  const hex = Array.from(fingerprint, (byte) => byte.toString(16).padStart(2, "0"));
  const priority = (i: number) => (126 << 24) + ((0xffff - i) << 8) + 255;
  return [
    "v=0",
    "o=- 1 1 IN IP4 0.0.0.0",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    ...candidates.map(
      ({ address, port }, i) =>
        `a=candidate:${i + 1} 1 udp ${priority(i)} ${address} ${port} typ host`,
    ),
    `a=ice-ufrag:${user}`,
    `a=ice-pwd:${password}`,
    "a=ice-options:trickle",
    `a=fingerprint:sha-256 ${hex.join(":").toUpperCase()}`,
    // The first device starts the encryption, once it knows whose code it read. If the second one
    // did, every page that opened the first code would try at once, and the first try would spoil
    // the others. One that waits for minutes would also run out of tries.
    `a=setup:${kind === "offer" ? "active" : "passive"}`,
    "a=mid:0",
    "a=sctp-port:5000",
    "",
  ].join("\r\n");
}
