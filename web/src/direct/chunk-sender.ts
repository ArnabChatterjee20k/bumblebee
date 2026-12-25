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

interface Outgoing {
  file: File;
  /** As it was offered. */
  size: number;
}

/** Streams the missing chunks over one link. */
export class ChunkSender {
  private readonly missing: Iterator<[number, number], undefined>;
  private readonly resends: [number, number][] = [];
  private readonly message: Uint8Array<ArrayBuffer>;
  private messageLength = 0;
  private sent = 0;
  private stored = 0;
  private paused = false;
  private stopped = false;
  private wake = () => {};

  constructor(
    private readonly link: Link,
    private readonly files: Outgoing[],
    missing: Missing,
  ) {
    this.missing = positions(missing);
    this.message = new Uint8Array(link.maxMessage);
  }

  /** Ends only through `stop`, because chunks may be asked for again until the very end. */
  async run(): Promise<void> {
    const readings: Reading[] = [];
    let readAhead = 0;
    while (!this.stopped) {
      while (readings.length < READ_AHEAD_FILES && readAhead < READ_AHEAD_BYTES) {
        const reading = this.readNext();
        if (!reading) break;
        readings.push(reading);
        readAhead += reading.length;
      }
      const reading = readings[0];
      if (!reading || this.sent + reading.length - this.stored > WINDOW) {
        if (this.messageLength > 0) await this.flush();
        else await this.change();
        continue;
      }
      readings.shift();
      readAhead -= reading.length;
      this.sent += reading.length;
      await this.write(await reading.frame);
    }
  }

  /** `bytes` is the total since this link opened. */
  confirm(bytes: number): void {
    if (bytes < this.stored || bytes > this.sent) throw new ProtocolError();
    this.stored = bytes;
    this.wake();
  }

  resend(file: number, chunk: number): void {
    const length = this.lengthOf(file, chunk);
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

  private lengthOf(file: number, chunk: number): number {
    return chunkLength(this.files[file]?.size ?? 0, chunk);
  }

  private readNext(): Reading | null {
    const position = this.resends.shift() ?? this.missing.next().value;
    if (!position) return null;
    const [index, chunk] = position;
    const frame = readFrame(this.files[index] as Outgoing, index, chunk);
    // The error shows up again when this frame's turn comes.
    frame.catch(() => {});
    return { length: this.lengthOf(index, chunk), frame };
  }

  /** Joins small frames and cuts big ones into full messages. */
  private async write(frame: Uint8Array): Promise<void> {
    let at = 0;
    while (at < frame.length && !this.stopped) {
      const piece = frame.subarray(at, at + this.message.length - this.messageLength);
      this.message.set(piece, this.messageLength);
      this.messageLength += piece.length;
      at += piece.length;
      if (this.messageLength === this.message.length) await this.flush();
    }
  }

  private async flush(): Promise<void> {
    while (this.paused && !this.stopped) await this.change();
    if (this.stopped || this.messageLength === 0) return;
    const message = this.message.subarray(0, this.messageLength);
    this.messageLength = 0;
    await this.link.sendData(message);
  }

  private change(): Promise<void> {
    return new Promise((resolve) => {
      this.wake = resolve;
    });
  }
}

async function readFrame(
  { file, size }: Outgoing,
  index: number,
  chunk: number,
): Promise<Uint8Array> {
  const start = chunk * CHUNK_SIZE;
  const length = chunkLength(size, chunk);
  const gone = () =>
    new Error(`“${file.name}” can no longer be read. Choose it again to continue.`);
  let data: ArrayBuffer;
  try {
    data = await file.slice(start, start + length).arrayBuffer();
  } catch {
    throw gone();
  }
  // Longer now: only its beginning would arrive, and look like all of it.
  if (data.byteLength !== length || file.size !== size) throw gone();
  return encodeFrame(index, chunk, new Uint8Array(data));
}

function* positions(missing: Missing): Generator<[number, number], undefined> {
  for (const [file, chunks] of missing) {
    for (const chunk of chunks) yield [file, chunk];
  }
}
