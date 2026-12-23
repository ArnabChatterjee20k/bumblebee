import { chunkLength, decodeHeader, type FileMeta, FRAME_HEADER, hash } from "../chunk";
import { WINDOW } from "./chunk-sender";
import { type Missing, ProtocolError } from "./messages";

const MAX_RESENDS = 5;

export interface Chunk {
  file: number;
  chunk: number;
  data: Uint8Array<ArrayBuffer>;
}

export interface ChunkHandlers {
  store(chunks: Chunk[]): Promise<void>;
  onStored(chunks: Chunk[]): void;
  onDamaged(chunk: Chunk): void;
  onError(error: unknown): void;
}

/** A frame that is still coming in. */
interface Incoming {
  header: Uint8Array;
  headerLength: number;
  frame: (Chunk & { hash: Uint8Array }) | null;
  dataLength: number;
}

/** Puts the frames of one link back together, checks them, and has them stored. */
export class ChunkReceiver {
  private readonly incoming: Incoming[];
  /** What the sender may still send. */
  private readonly awaited = new Set<string>();
  private readonly resends = new Map<string, number>();
  private readonly queue: { chunk: Chunk; intact: Promise<boolean> }[] = [];
  private unstored = 0;
  private storing: Promise<void> | null = null;

  constructor(
    private readonly files: FileMeta[],
    missing: Missing,
    lanes: number,
    private readonly handlers: ChunkHandlers,
  ) {
    for (const [file, chunks] of missing) {
      for (const chunk of chunks) this.awaited.add(`${file}/${chunk}`);
    }
    this.incoming = Array.from({ length: lanes }, () => ({
      header: new Uint8Array(FRAME_HEADER),
      headerLength: 0,
      frame: null,
      dataLength: 0,
    }));
  }

  receive(lane: number, bytes: Uint8Array): void {
    const incoming = this.incoming[lane] as Incoming;
    let at = 0;
    while (at < bytes.length) {
      if (!incoming.frame) {
        const piece = bytes.subarray(at, at + FRAME_HEADER - incoming.headerLength);
        incoming.header.set(piece, incoming.headerLength);
        incoming.headerLength += piece.length;
        at += piece.length;
        if (incoming.headerLength === FRAME_HEADER) this.begin(incoming);
        continue;
      }
      const { data } = incoming.frame;
      const piece = bytes.subarray(at, at + data.length - incoming.dataLength);
      data.set(piece, incoming.dataLength);
      incoming.dataLength += piece.length;
      at += piece.length;
      if (incoming.dataLength === data.length) this.complete(incoming.frame, incoming);
    }
  }

  /** Bytes that are here but not stored yet. */
  get arriving(): number {
    const toCome = this.incoming.map(({ frame, dataLength }) =>
      frame ? frame.data.length - dataLength : 0,
    );
    return this.unstored - toCome.reduce((sum, bytes) => sum + bytes, 0);
  }

  /** Resolves when everything received so far is stored. */
  async settled(): Promise<void> {
    await this.storing;
  }

  private begin(incoming: Incoming): void {
    const { file, chunk, length, hash } = decodeHeader(incoming.header);
    this.unstored += length;
    if (
      !this.awaited.delete(`${file}/${chunk}`) ||
      length !== chunkLength(this.files[file]?.size ?? 0, chunk) ||
      this.unstored > WINDOW
    ) {
      throw new ProtocolError();
    }
    incoming.frame = { file, chunk, hash, data: new Uint8Array(length) };
    incoming.dataLength = 0;
  }

  private complete({ hash: expected, ...chunk }: Chunk & { hash: Uint8Array }, incoming: Incoming) {
    incoming.frame = null;
    incoming.headerLength = 0;
    const intact = hash(chunk.data).then((actual) =>
      actual.every((byte, i) => byte === expected[i]),
    );
    this.queue.push({ chunk, intact });
    this.storing ??= this.storeAll();
  }

  /** Whatever arrives while one batch is written becomes the next batch. */
  private async storeAll(): Promise<void> {
    try {
      while (this.queue.length > 0) await this.storeBatch(this.queue.splice(0));
    } catch (error) {
      this.handlers.onError(error);
    } finally {
      this.storing = null;
    }
  }

  private async storeBatch(batch: { chunk: Chunk; intact: Promise<boolean> }[]): Promise<void> {
    const good: Chunk[] = [];
    for (const { chunk, intact } of batch) {
      if (await intact) good.push(chunk);
      else this.askAgain(chunk);
    }
    if (good.length === 0) return;
    await this.handlers.store(good);
    for (const { data } of good) this.unstored -= data.length;
    this.handlers.onStored(good);
  }

  private askAgain(chunk: Chunk): void {
    const key = `${chunk.file}/${chunk.chunk}`;
    const count = (this.resends.get(key) ?? 0) + 1;
    if (count > MAX_RESENDS) throw new Error("The connection keeps damaging the data. Try again.");
    this.resends.set(key, count);
    this.awaited.add(key);
    this.unstored -= chunk.data.length;
    this.handlers.onDamaged(chunk);
  }
}
