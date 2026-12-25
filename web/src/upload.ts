import {
  ApiError,
  beginTransfer,
  deleteTransfer,
  getTransfer,
  type Missing,
  type Recipient,
  sendFrames,
  type Transfer,
  type TransferProgress,
} from "./api";
import { CHUNK_SIZE, chunkLength, encodeFrame } from "./chunk";
import type { OutgoingFile } from "./direct";
import { detailsOf } from "./file-details";
import { Observable } from "./observable";
import { SpeedMeter } from "./speed";

export type UploadStatus =
  | "preparing"
  | "sending"
  | "waiting" // for a connection; goes on by itself
  | "paused"
  | "done"
  | "cancelled"
  | "failed";

const PARALLEL_REQUESTS = 4;
/** Slower than this per request, more at once would only mean more to repeat after a pause. */
const SLOW_REQUEST_MS = 2000;
/** Keeps the headers of many tiny files well inside the server's request limit. */
const MAX_PIECES = 256;
const MAX_DAMAGED = 3;
const RETRY_MS = [500, 1000, 2000, 4000];

export interface Piece {
  file: number;
  chunk: number;
  length: number;
}

/** Fills each request up to one chunk of data, so small files travel together. */
export function* batches(missing: Missing, sizes: number[]): Generator<Piece[]> {
  let batch: Piece[] = [];
  let bytes = 0;
  for (const [file, chunks] of missing) {
    for (const chunk of chunks) {
      const length = chunkLength(sizes[file] ?? 0, chunk);
      if (batch.length > 0 && (bytes + length > CHUNK_SIZE || batch.length === MAX_PIECES)) {
        yield batch;
        batch = [];
        bytes = 0;
      }
      batch.push({ file, chunk, length });
      bytes += length;
    }
  }
  if (batch.length > 0) yield batch;
}

/** It has a reason of its own not to take files, which only shows when it is sent some. */
const isRefused = (error: unknown) =>
  error instanceof ApiError && error.status >= 500 && error.code !== "too_slow";

/** All data has arrived, but saving a file under its name failed. */
const isUnsaved = (missing: Missing) =>
  missing.length > 0 && missing.every(([, chunks]) => chunks.length === 0);

const totalLength = (pieces: Piece[]) => pieces.reduce((sum, piece) => sum + piece.length, 0);

class UnreadableFile extends Error {
  constructor(path: string) {
    super(`“${path}” was changed, moved or deleted. Choose it again to send it.`);
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

export const uploadCalls = { beginTransfer, getTransfer, deleteTransfer, sendFrames };

/** Sends files to the server and keeps going through lost connections. */
export class Upload extends Observable {
  private static count = 0;

  readonly key = `upload:${Upload.count++}`;
  readonly size: number;
  finishedAt: number | null = null;
  status: UploadStatus = "preparing";
  message: string | null = null;
  transfer: Transfer | null = null;
  /** Stopped because the session ended, not by the person, so it goes on after pairing again. */
  waitsForSession = false;

  private readonly sizes: number[];
  private stored = 0;
  /** Bytes on their way, per running request. */
  private inFlight = new Map<Piece[], number>();
  private meter = new SpeedMeter();
  private stopper: AbortController | null = null;
  /** Not stopped by a pause or cancel, because the server may already have begun. */
  private beginning: Promise<TransferProgress> | null = null;

  constructor(
    readonly recipient: Recipient,
    readonly files: OutgoingFile[],
    private readonly onSignedOut: () => void,
    private readonly calls = uploadCalls,
  ) {
    super();
    this.sizes = files.map((file) => detailsOf(file).size);
    this.size = this.sizes.reduce((sum, size) => sum + size, 0);
  }

  get label(): string {
    return this.transfer?.label ?? this.files[0]?.path.split("/")[0] ?? "";
  }

  get transferred(): number {
    let bytes = this.stored;
    // While the computer refuses everything, what is on its way does not get anywhere.
    if (this.status === "waiting") return bytes;
    for (const sent of this.inFlight.values()) bytes += sent;
    return bytes;
  }

  get speed(): number {
    return this.status === "sending" ? this.meter.bytesPerSecond : 0;
  }

  get active(): boolean {
    return this.status === "preparing" || this.status === "sending" || this.status === "waiting";
  }

  /** Starts, goes on after a pause, or tries again right now. */
  async start(): Promise<void> {
    if (this.status === "done" || this.status === "cancelled") return;
    this.stop();
    const stopper = new AbortController();
    this.stopper = stopper;
    this.waitsForSession = false;
    const { signal } = stopper;
    this.set("preparing");
    let failures = 0;
    let refused = false;
    while (!signal.aborted) {
      const storedBefore = this.stored;
      try {
        let { transfer, missing } = this.transfer
          ? await this.calls.getTransfer(this.transfer.id, signal)
          : await this.begin();
        if (signal.aborted) return;
        this.stored = this.size - this.bytesIn(missing);
        if (isUnsaved(missing)) {
          // Beginning again makes the server retry that.
          ({ transfer, missing } = await this.begin());
          if (signal.aborted) return;
          if (isUnsaved(missing)) {
            throw new ApiError(500, "internal", "The computer could not save the files yet.");
          }
        }
        this.transfer = transfer;
        if (transfer.complete) {
          this.finishedAt = Date.now();
          return this.set("done");
        }
        // Its reason stays on the screen until something is stored again.
        if (!refused) this.set("sending");
        // Nothing missing: the last file is being finished right now. Beginning again at that moment
        // could send everything a second time.
        if (missing.length === 0) await sleep(500, signal);
        else await this.sendAll(missing, signal);
      } catch (error) {
        if (signal.aborted) return;
        if (!this.canRetry(error)) return;
        refused = isRefused(error);
        failures = this.stored > storedBefore ? 0 : failures + 1;
        this.set("waiting", (error as Error).message);
        await sleep(RETRY_MS[Math.min(failures, RETRY_MS.length - 1)] ?? 0, signal);
      }
    }
  }

  pause(): void {
    if (!this.active) return;
    this.stop();
    this.set("paused");
  }

  async cancel(): Promise<void> {
    const begun = this.beginning?.catch(() => null);
    this.stop();
    this.set("cancelled");
    const transfer = this.transfer ?? (await begun)?.transfer;
    if (transfer) await this.calls.deleteTransfer(transfer.id);
  }

  /** Pairing again may give this device a new id, so begin anew; the server finds the rest. */
  sessionEnded(): void {
    if (this.status === "done" || this.status === "cancelled") return;
    this.transfer = null;
    this.beginning = null;
    if (!this.active) return;
    this.stop();
    this.waitsForSession = true;
    this.set("paused");
  }

  /** Stops without telling the server, because another upload takes over the same transfer. */
  abandon(): void {
    this.stop();
    this.set("cancelled");
  }

  private begin(): Promise<TransferProgress> {
    if (this.beginning) return this.beginning;
    const beginning = this.calls.beginTransfer(this.recipient, this.files.map(detailsOf));
    beginning.then(
      ({ transfer }) => {
        if (this.beginning !== beginning) return;
        this.beginning = null;
        this.transfer = transfer;
      },
      () => {
        if (this.beginning === beginning) this.beginning = null;
      },
    );
    this.beginning = beginning;
    return beginning;
  }

  private bytesIn(missing: Missing): number {
    let bytes = 0;
    for (const [file, chunks] of missing) {
      for (const chunk of chunks) bytes += chunkLength(this.sizes[file] ?? 0, chunk);
    }
    return bytes;
  }

  private async sendAll(missing: Missing, signal: AbortSignal): Promise<void> {
    const round = new AbortController();
    const stop = () => round.abort();
    signal.addEventListener("abort", stop);
    const queue = batches(missing, this.sizes);
    // Not for…of, because leaving it early would end the queue for the other workers.
    const sendNext = async (): Promise<boolean> => {
      const { value: batch } = queue.next();
      if (!batch || round.signal.aborted) return false;
      await this.sendBatch(batch, round.signal);
      return true;
    };
    const work = async () => {
      while (await sendNext());
    };
    const workers: Promise<void>[] = [];
    try {
      const startedAt = performance.now();
      if (!(await sendNext())) return;
      const slow = performance.now() - startedAt > SLOW_REQUEST_MS;
      for (let i = 0; i < (slow ? 1 : PARALLEL_REQUESTS); i++) workers.push(work());
      await Promise.all(workers);
    } finally {
      signal.removeEventListener("abort", stop);
      stop();
      await Promise.allSettled(workers);
    }
  }

  private async sendBatch(batch: Piece[], signal: AbortSignal): Promise<void> {
    const length = totalLength(batch);
    try {
      for (let damaged = 0; ; damaged++) {
        const body = new Blob(await Promise.all(batch.map((piece) => this.frame(piece))));
        try {
          await this.calls.sendFrames(
            this.transfer?.id ?? "",
            body,
            (fraction) => {
              if (signal.aborted) return;
              this.inFlight.set(batch, fraction * length);
              this.progressed();
            },
            signal,
          );
          break;
        } catch (error) {
          const retry = error instanceof ApiError && error.status === 422 && damaged < MAX_DAMAGED;
          if (!retry) throw error;
        }
      }
      // After an abort the server is asked again what it has.
      if (!signal.aborted) this.stored += length;
    } finally {
      this.inFlight.delete(batch);
    }
    if (!signal.aborted && this.status === "waiting") this.set("sending");
    this.progressed();
  }

  private async frame({ file, chunk, length }: Piece) {
    const source = this.files[file];
    if (!source) throw new Error("The computer asked for a file that was not chosen.");
    const start = chunk * CHUNK_SIZE;
    let data: Uint8Array<ArrayBuffer>;
    try {
      data = new Uint8Array(await source.file.slice(start, start + length).arrayBuffer());
    } catch {
      throw new UnreadableFile(source.path);
    }
    // Longer now: only its beginning would arrive, and look like all of it.
    if (data.length !== length || source.file.size !== this.sizes[file])
      throw new UnreadableFile(source.path);
    return encodeFrame(file, chunk, data);
  }

  /** Decides what an error means. Returns true when waiting and trying again can help. */
  private canRetry(error: unknown): boolean {
    if (!(error instanceof ApiError)) {
      this.set("failed", (error as Error).message);
      return false;
    }
    const { status, message } = error;
    if (status === 0 || status === 429 || (status >= 500 && status !== 507)) return true;
    if (status === 401) {
      this.sessionEnded();
      this.onSignedOut();
    } else if (status === 404 && !this.transfer) {
      const text =
        "The computer doesn’t know the other device any more. Choose who to send to again.";
      this.set("failed", text);
    } else if (status === 404) {
      this.set("cancelled", "Stopped by the other device.");
    } else if (status === 507) {
      this.set("failed", "The computer’s disk is full. Free some space, then try again.");
    } else {
      this.set("failed", message);
    }
    return false;
  }

  private stop(): void {
    this.stopper?.abort();
    this.stopper = null;
  }

  private progressed(): void {
    this.meter.record(this.transferred);
    this.changed();
  }

  private set(status: UploadStatus, message: string | null = null): void {
    if (status !== this.status) this.meter.reset();
    this.status = status;
    this.message = message;
    this.changed();
  }
}
