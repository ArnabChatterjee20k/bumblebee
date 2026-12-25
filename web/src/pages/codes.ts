/**
 * What two devices need to know about each other to connect, short enough for a QR code. Whatever is
 * read here can come from anyone: only checked fields are taken, never a piece of SDP.
 */
export type CodeKind = "offer" | "answer";

export interface Candidate {
  /** An IP address, or a `.local` name that Chrome and Safari use to hide it. */
  address: string;
  port: number;
}

export interface Code {
  kind: CodeKind;
  /** Made by the first device. The answer repeats it, so that it is not taken for another one. */
  id: string;
  user: string;
  password: string;
  fingerprint: Uint8Array;
  candidates: Candidate[];
}

/** For people, when a code can't be read. */
export class CodeError extends Error {}

const VERSION = 1;
export const ID_BYTES = 6;
const FINGERPRINT_BYTES = 32;
/** One network card has one or two addresses. More only make the code hard to scan. */
export const MAX_CANDIDATES = 5;
/** Bytes of the longest code: the fixed part, two secrets of 63 characters, and the candidates. */
const MAX_BYTES = 1 + ID_BYTES + 2 * (1 + 48) + FINGERPRINT_BYTES + 1 + MAX_CANDIDATES * 19;
export const MAX_TEXT = Math.ceil((MAX_BYTES * 4) / 3);

/** The characters that WebRTC allows in its two secrets, which are also the ones of base64. */
const SECRET = /^[A-Za-z0-9+/]+$/;
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** From the standard: shorter ones could be guessed. */
const MIN_USER = 4;
const MIN_PASSWORD = 22;
const MAX_SECRET = 63;

const IPV4 = 4;
const IPV6 = 6;
const LOCAL = 1;

export function writeCode(code: Code): string {
  const bytes = [(VERSION << 4) | (code.kind === "offer" ? 0 : 1), ...fromHex(code.id)];
  for (const secret of [code.user, code.password]) {
    bytes.push(secret.length, ...packSecret(secret));
  }
  const candidates = code.candidates.slice(0, MAX_CANDIDATES);
  bytes.push(...code.fingerprint, candidates.length);
  for (const { address, port } of candidates) {
    bytes.push(...packAddress(address), port >> 8, port & 255);
  }
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Throws a `CodeError` for everything that `writeCode` would not write. */
export function readCode(text: string): Code {
  if (text.length > MAX_TEXT || !/^[\w-]+$/.test(text)) throw broken();
  const reader = new Reader(toBytes(text));
  const first = reader.byte();
  if (first >> 4 !== VERSION) {
    throw new CodeError(
      "This code is from another version of this page. Reload the page on both devices and start again.",
    );
  }
  if ((first & 15) > 1) throw broken();
  const code: Code = {
    kind: (first & 15) === 0 ? "offer" : "answer",
    id: toHex(reader.bytes(ID_BYTES)),
    user: reader.secret(MIN_USER),
    password: reader.secret(MIN_PASSWORD),
    fingerprint: reader.bytes(FINGERPRINT_BYTES),
    candidates: [],
  };
  const count = reader.byte();
  // None at all: a hotspot without mobile data, where the browser hides the rest.
  if (count > MAX_CANDIDATES) throw broken();
  for (let i = 0; i < count; i++) code.candidates.push(reader.candidate());
  // Also refuses bits at the end that say nothing, so that there is one way to write a code.
  if (!reader.isAtEnd || writeCode(code) !== text) throw broken();
  return code;
}

const broken = () => new CodeError("This code is not complete, or not from this page. Try again.");

class Reader {
  private at = 0;

  constructor(private readonly all: Uint8Array) {}

  get isAtEnd(): boolean {
    return this.at === this.all.length;
  }

  bytes(length: number): Uint8Array {
    const end = this.at + length;
    if (end > this.all.length) throw broken();
    const part = this.all.slice(this.at, end);
    this.at = end;
    return part;
  }

  byte(): number {
    return this.bytes(1)[0] as number;
  }

  secret(shortest: number): string {
    const length = this.byte();
    if (length < shortest || length > MAX_SECRET) throw broken();
    return unpackSecret(this.bytes(Math.ceil((length * 6) / 8)), length);
  }

  candidate(): Candidate {
    const kind = this.byte();
    let address: string;
    if (kind === IPV4) address = this.bytes(4).join(".");
    else if (kind === IPV6) address = groups(this.bytes(16), 2).join(":");
    else if (kind === LOCAL) address = `${toUuid(this.bytes(16))}.local`;
    else throw broken();
    if (!isUsable(address)) throw broken();
    const port = this.byte() * 256 + this.byte();
    if (port === 0) throw broken();
    return { address, port };
  }
}

/** Not this device itself, nor everyone at once. */
export function isUsable(address: string): boolean {
  if (/^\d+\./.test(address)) {
    const [first = 0, second] = address.split(".").map(Number);
    const isLinkLocal = first === 169 && second === 254;
    return first !== 0 && first !== 127 && first < 224 && !isLinkLocal;
  }
  if (isHidden(address)) return UUID_NAME.test(address);
  const bytes = ipv6Bytes(address);
  // Ones that are only valid together with the name of a network card, such as fe80, don't help either.
  const isLinkLocal = bytes?.[0] === 0xfe && ((bytes[1] ?? 0) & 0xc0) === 0x80;
  return bytes !== null && bytes[0] !== 0 && bytes[0] !== 0xff && !isLinkLocal;
}

/** Behind a name that only the browsers on the same network can look up, and not on every network. */
export const isHidden = (address: string) => address.endsWith(".local");

const UUID_NAME = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.local$/;

function packAddress(address: string): number[] {
  if (isHidden(address)) {
    return [LOCAL, ...fromHex(address.slice(0, -".local".length).replace(/-/g, ""))];
  }
  if (address.includes(":")) return [IPV6, ...(ipv6Bytes(address) as number[])];
  return [IPV4, ...address.split(".").map(Number)];
}

/** The 16 bytes of an address such as "2001:db8::1", or null. */
function ipv6Bytes(address: string): number[] | null {
  const [head = "", tail, ...more] = address.split("::");
  if (more.length > 0) return null;
  const split = (part: string) => (part ? part.split(":") : []);
  const [before, after] = [split(head), split(tail ?? "")];
  const missing = 8 - before.length - after.length;
  if (tail === undefined ? missing !== 0 : missing < 1) return null;
  const all = [...before, ...Array<string>(missing).fill("0"), ...after];
  if (!all.every((group) => /^[0-9a-f]{1,4}$/i.test(group))) return null;
  return all.flatMap((group) => {
    const value = Number.parseInt(group, 16);
    return [value >> 8, value & 255];
  });
}

const groups = (bytes: Uint8Array, size: number) =>
  Array.from({ length: bytes.length / size }, (_, i) =>
    toHex(bytes.subarray(i * size, (i + 1) * size)),
  );

function toUuid(bytes: Uint8Array): string {
  const hex = toHex(bytes);
  return [0, 8, 12, 16, 20, 32]
    .flatMap((end, i, all) => (i ? [hex.slice(all[i - 1], end)] : []))
    .join("-");
}

/** Every character has 6 bits. */
function packSecret(secret: string): number[] {
  if (secret.length > MAX_SECRET || !SECRET.test(secret)) {
    throw new CodeError("This browser can’t make a code. Use another one.");
  }
  const bits = [...secret].map((c) => LETTERS.indexOf(c).toString(2).padStart(6, "0")).join("");
  return (bits.match(/.{1,8}/g) ?? []).map((byte) => Number.parseInt(byte.padEnd(8, "0"), 2));
}

function unpackSecret(bytes: Uint8Array, length: number): string {
  const bits = Array.from(bytes, (byte) => byte.toString(2).padStart(8, "0")).join("");
  return Array.from({ length }, (_, i) =>
    LETTERS.charAt(Number.parseInt(bits.slice(i * 6, i * 6 + 6), 2)),
  ).join("");
}

function toBytes(text: string): Uint8Array {
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(binary, (c) => c.charCodeAt(0));
  } catch {
    throw broken();
  }
}

const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const fromHex = (hex: string) => (hex.match(/../g) ?? []).map((byte) => Number.parseInt(byte, 16));
