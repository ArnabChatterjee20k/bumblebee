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

/** Puts the frames of one link back together, checks them, and has them stored. */
export class ChunkReceiver {
  private readonly header = new Uint8Array(FRAME_HEADER);
  private headerLength = 0;
  private current: (Chunk & { hash: Uint8Array }) | null = null;
  private currentLength = 0;

  /** Where the sender is in `missing`. */
  private entry = 0;
  private entryChunk = 0;
  private readonly resends = new Map<string, number>();
  private readonly awaited = new Set<string>();

  private readonly queue: { chunk: Chunk; intact: Promise<boolean> }[] = [];
  private unstored = 0;
  private storing: Promise<void> | null = null;

  constructor(
    private readonly files: FileMeta[],
    private readonly missing: Missing,
    private readonly handlers: ChunkHandlers,
  ) {}

  receive(bytes: Uint8Array): void {
    let at = 0;
    while (at < bytes.length) {
      if (!this.current) {
        const piece = bytes.subarray(at, at + FRAME_HEADER - this.headerLength);
        this.header.set(piece, this.headerLength);
        this.headerLength += piece.length;
        at += piece.length;
        if (this.headerLength === FRAME_HEADER) this.begin();
        continue;
      }
      const { data } = this.current;
      const piece = bytes.subarray(at, at + data.length - this.currentLength);
      data.set(piece, this.currentLength);
      this.currentLength += piece.length;
      at += piece.length;
      if (this.currentLength === data.length) this.complete(this.current);
    }
  }

  /** Resolves when everything received so far is stored. */
  async settled(): Promise<void> {
    await this.storing;
  }

  private begin(): void {
    const { file, chunk, length, hash } = decodeHeader(this.header);
    if (!this.awaited.delete(`${file}/${chunk}`)) this.advance(file, chunk);
    this.unstored += length;
    if (length !== chunkLength(this.files[file]?.size ?? 0, chunk) || this.unstored > WINDOW) {
      throw new ProtocolError();
    }
    this.headerLength = 0;
    this.current = { file, chunk, hash, data: new Uint8Array(length) };
    this.currentLength = 0;
  }

  /** Chunks must come in the order they were asked for. */
  private advance(file: number, chunk: number): void {
    const next = this.missing[this.entry];
    if (next?.[0] !== file || next[1][this.entryChunk] !== chunk) throw new ProtocolError();
    this.entryChunk++;
    if (this.entryChunk === next[1].length) {
      this.entry++;
      this.entryChunk = 0;
    }
  }

  private complete({ hash: expected, ...chunk }: Chunk & { hash: Uint8Array }): void {
    this.current = null;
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
