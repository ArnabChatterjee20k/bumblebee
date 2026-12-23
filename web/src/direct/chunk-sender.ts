import { CHUNK_SIZE, chunkLength, encodeFrame } from "../chunk";
import type { Link } from "./link";
import { type Missing, ProtocolError } from "./messages";

/** The most data that may be on its way without being confirmed as stored. */
export const WINDOW = 64 * 1024 * 1024;
const READ_AHEAD_BYTES = 3 * CHUNK_SIZE;
const READ_AHEAD_FILES = 64;

interface Reading {
  length: number;
  frame: Promise<Uint8Array>;
}

/** A message being filled for one lane. */
interface Outgoing {
  lane: number;
  message: Uint8Array<ArrayBuffer>;
  length: number;
}

/** Streams the missing chunks over one link. Each chunk stays on one lane. */
export class ChunkSender {
  private readonly missing: Iterator<[number, number], undefined>;
  private readonly resends: [number, number][] = [];
  private readonly readings: Reading[] = [];
  private readAhead = 0;
  private sent = 0;
  private stored = 0;
  private paused = false;
  private stopped = false;
  private waiting: (() => void)[] = [];

  constructor(
    private readonly link: Link,
    private readonly files: File[],
    missing: Missing,
  ) {
    this.missing = positions(missing);
  }

  /** Ends only through `stop`, because chunks may be asked for again until the very end. */
  async run(): Promise<void> {
    await Promise.all(Array.from({ length: this.link.lanes }, (_, lane) => this.fill(lane)));
  }

  private async fill(lane: number): Promise<void> {
    const out: Outgoing = { lane, message: new Uint8Array(this.link.maxMessage), length: 0 };
    while (!this.stopped) {
      const reading = this.take();
      if (reading) await this.write(await reading.frame, out);
      else if (out.length > 0) await this.flush(out);
      else await this.change();
    }
  }

  /** The next chunk, or null when nothing may be sent right now. */
  private take(): Reading | null {
    while (this.readings.length < READ_AHEAD_FILES && this.readAhead < READ_AHEAD_BYTES) {
      const reading = this.readNext();
      if (!reading) break;
      this.readings.push(reading);
      this.readAhead += reading.length;
    }
    const [reading] = this.readings;
    if (!reading || this.sent + reading.length - this.stored > WINDOW) return null;
    this.readings.shift();
    this.readAhead -= reading.length;
    this.sent += reading.length;
    return reading;
  }

  /** `bytes` is the total since this link opened. */
  confirm(bytes: number): void {
    if (bytes < this.stored || bytes > this.sent) throw new ProtocolError();
    this.stored = bytes;
    this.wake();
  }

  resend(file: number, chunk: number): void {
    const length = chunkLength(this.files[file]?.size ?? 0, chunk);
    if (length === 0) throw new ProtocolError();
    this.sent -= length;
    this.resends.push([file, chunk]);
    this.wake();
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.wake();
  }

  stop(): void {
    this.stopped = true;
    this.wake();
  }

  private readNext(): Reading | null {
    const position = this.resends.shift() ?? this.missing.next().value;
    if (!position) return null;
    const [index, chunk] = position;
    const file = this.files[index] as File;
    const frame = readFrame(file, index, chunk);
    // The error shows up again when this frame's turn comes.
    frame.catch(() => {});
    return { length: chunkLength(file.size, chunk), frame };
  }

  /** Joins small frames and cuts big ones into full messages. */
  private async write(frame: Uint8Array, out: Outgoing): Promise<void> {
    let at = 0;
    while (at < frame.length && !this.stopped) {
      const piece = frame.subarray(at, at + out.message.length - out.length);
      out.message.set(piece, out.length);
      out.length += piece.length;
      at += piece.length;
      if (out.length === out.message.length) await this.flush(out);
    }
  }

  private async flush(out: Outgoing): Promise<void> {
    while (this.paused && !this.stopped) await this.change();
    if (this.stopped) return;
    const message = out.message.subarray(0, out.length);
    out.length = 0;
    await this.link.sendData(out.lane, message);
  }

  private change(): Promise<void> {
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  private wake(): void {
    for (const resume of this.waiting.splice(0)) resume();
  }
}

async function readFrame(file: File, index: number, chunk: number): Promise<Uint8Array> {
  const start = chunk * CHUNK_SIZE;
  let data: ArrayBuffer;
  try {
    data = await file.slice(start, start + CHUNK_SIZE).arrayBuffer();
  } catch {
    throw new Error(`“${file.name}” can no longer be read. Choose it again to continue.`);
  }
  return encodeFrame(index, chunk, new Uint8Array(data));
}

function* positions(missing: Missing): Generator<[number, number], undefined> {
  for (const [file, chunks] of missing) {
    for (const chunk of chunks) yield [file, chunk];
  }
}
