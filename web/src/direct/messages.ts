import type { FileMeta } from "../chunk";
import { chunkCount, chunkLength } from "../chunk";

/** `[file, [chunk, …]]`, both in rising order. */
export type Missing = [number, number[]][];

/** Lets both devices find and recognise each other after a lost connection. */
export interface ReconnectKey {
  tag: string;
  secret: string;
}

export interface Offer {
  type: "offer";
  /** Random and remembered, so transfers from different senders never mix. */
  device: string;
  transfer: string;
  label: string;
  files: FileMeta[];
  /** Fixes the sender's part of the check number. An earlier version doesn't send it. */
  commitment?: string;
  /** Only in the first offer. An earlier version of the page doesn't send it. */
  reconnect?: ReconnectKey;
  /** Shows that the sender knows the secret of an earlier try. */
  proof?: string;
}

export interface Accept {
  type: "accept";
  missing: Missing;
  reconnect: ReconnectKey;
  proof?: string;
}

const reasons = ["full", "storage", "tries", "unclear"] as const;
/**
 * Why a transfer was cancelled: no space left, storage that fails, too many offers that came to
 * nothing, or an offer that can't be right.
 */
export type Reason = (typeof reasons)[number];

export interface Cancel {
  type: "cancel";
  reason?: Reason;
  /** Bytes, only with "full". An earlier version of the page doesn't send them. */
  needed?: number;
  space?: number;
}

export type Control =
  | Offer
  | Accept
  | { type: "random"; part: string }
  /** First on a connection that came back, from both sides, before anything about the files. */
  | { type: "known"; proof: string }
  | { type: "pinNeeded"; wrong: boolean }
  | { type: "pin"; pin: string }
  /** An earlier version of the page doesn't know "waits". */
  | { type: "stored"; bytes: number; waits?: "space" }
  | { type: "resend"; file: number; chunk: number }
  | Cancel
  | { type: "decline" | "done" | "pause" | "resume" };

export const MAX_FILES = 100_000;
/** About 8 TB. The receiver lists the pieces it needs, so the size of that list has to be limited. */
const MAX_CHUNKS = 1_000_000;
const MAX_TEXT = 32 * 1024 * 1024;
const MAX_PATH = 4096;
/** Even when every character needs a 6-byte escape this stays below 64 KiB. */
const PART_LENGTH = 10_000;

/** The other device broke the rules, so nothing it says can be trusted any more. */
export class ProtocolError extends Error {
  constructor() {
    super("The other device sent something unexpected. Reload the page on both devices.");
  }
}

/** Only the offer itself is wrong, so the person who sent it should hear of it. */
export class OfferError extends ProtocolError {}

function insist(condition: boolean): asserts condition {
  if (!condition) throw new ProtocolError();
}

export function encodeControl(message: Control): string[] {
  const text = JSON.stringify(message);
  if (text.length <= PART_LENGTH) return [text];
  if (text.length > MAX_TEXT) throw new Error("These are too many files to send at once.");
  const parts: string[] = [];
  for (let at = 0; at < text.length; at += PART_LENGTH) {
    parts.push(
      JSON.stringify({
        type: "part",
        id: 0,
        last: at + PART_LENGTH >= text.length,
        text: text.slice(at, at + PART_LENGTH),
      }),
    );
  }
  return parts;
}

/** Joins parts and checks every field. */
export class ControlReader {
  private parts: string[] = [];
  private length = 0;

  /** Null when more parts have to come first. */
  read(text: string): Control | null {
    const message = parse(text);
    if (message.type !== "part") return check(message);
    insist(typeof message.text === "string");
    this.length += message.text.length;
    insist(this.length <= MAX_TEXT);
    this.parts.push(message.text);
    if (message.last !== true) return null;
    const joined = this.parts.join("");
    this.parts = [];
    this.length = 0;
    return check(parse(joined));
  }
}

type Fields = Record<string, unknown>;

function parse(text: string): Fields {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ProtocolError();
  }
  insist(isFields(value));
  return value;
}

const isFields = (value: unknown): value is Fields => typeof value === "object" && value !== null;

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isHex = (value: unknown, length: number): value is string =>
  typeof value === "string" && value.length === length && /^[0-9a-f]*$/.test(value);

function check(message: Fields): Control {
  const { type } = message;
  switch (type) {
    case "offer":
      try {
        return checkOffer(message);
      } catch {
        throw new OfferError();
      }
    case "accept": {
      const { missing, reconnect, proof } = message;
      insist(Array.isArray(missing) && (proof === undefined || isHex(proof, 64)));
      return { type, missing: missing as Missing, reconnect: checkKey(reconnect), proof };
    }
    case "random":
      insist(isHex(message.part, 32));
      return { type, part: message.part };
    case "known":
      insist(isHex(message.proof, 64));
      return { type, proof: message.proof };
    case "pinNeeded":
      return { type, wrong: message.wrong === true };
    case "pin":
      insist(typeof message.pin === "string");
      return { type, pin: message.pin };
    case "stored":
      insist(isCount(message.bytes));
      return { type, bytes: message.bytes, waits: message.waits === "space" ? "space" : undefined };
    case "resend":
      insist(isCount(message.file) && isCount(message.chunk));
      return { type, file: message.file, chunk: message.chunk };
    case "decline":
    case "done":
    case "pause":
    case "resume":
      return { type };
    case "cancel":
      return {
        type,
        reason: reasons.find((reason) => reason === message.reason),
        needed: isCount(message.needed) ? message.needed : undefined,
        space: isCount(message.space) ? message.space : undefined,
      };
    default:
      throw new ProtocolError();
  }
}

function checkKey(key: unknown): ReconnectKey {
  insist(isFields(key) && isHex(key.tag, 32) && isHex(key.secret, 32));
  return { tag: key.tag, secret: key.secret };
}

function checkOffer({
  device,
  transfer,
  label,
  files,
  commitment,
  reconnect,
  proof,
}: Fields): Offer {
  insist(isHex(device, 32) && isHex(transfer, 64) && typeof label === "string");
  insist(proof === undefined || isHex(proof, 64));
  insist(commitment === undefined || isHex(commitment, 64));
  insist(Array.isArray(files) && files.length > 0 && files.length <= MAX_FILES);
  let total = 0;
  const checked = files.map((file: unknown) => {
    insist(isFields(file));
    const { path, size, modified } = file;
    insist(typeof path === "string" && isSafePath(path) && isCount(size));
    insist(typeof modified === "number" && Number.isSafeInteger(modified));
    insist(chunkCount(size) <= 2 ** 32);
    total += size;
    return { path, size, modified };
  });
  insist(Number.isSafeInteger(total));
  return {
    type: "offer",
    device,
    transfer,
    label: label.slice(0, 200),
    files: checked,
    commitment,
    reconnect: reconnect === undefined ? undefined : checkKey(reconnect),
    proof,
  };
}

function isSafePath(path: string): boolean {
  return (
    path.length <= MAX_PATH &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

/** Sizes are only claims, so call this before anything is made that grows with them. */
export function insistPossibleSize(files: { size: number }[]): void {
  const chunks = files.reduce((sum, { size }) => sum + chunkCount(size), 0);
  if (chunks > MAX_CHUNKS) {
    throw new Error("That is too much to send at once. Send it in several parts.");
  }
}

/** Throws unless every chunk exists and none is named twice. */
export function checkMissing(missing: Missing, files: FileMeta[]): void {
  let lastFile = -1;
  for (const entry of missing) {
    insist(Array.isArray(entry) && Array.isArray(entry[1]));
    const [file, chunks] = entry;
    const size = files[file]?.size;
    insist(isCount(file) && file > lastFile && size !== undefined && chunks.length > 0);
    lastFile = file;
    let lastChunk = -1;
    for (const chunk of chunks) {
      insist(isCount(chunk) && chunk > lastChunk && chunk < chunkCount(size));
      lastChunk = chunk;
    }
  }
}

export function missingBytes(missing: Missing, files: FileMeta[]): number {
  let total = 0;
  for (const [file, chunks] of missing) {
    const size = files[file]?.size ?? 0;
    for (const chunk of chunks) total += chunkLength(size, chunk);
  }
  return total;
}
