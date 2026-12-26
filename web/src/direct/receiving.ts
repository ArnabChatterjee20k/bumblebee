import { chunkCount, chunkLength } from "../chunk";
import { sizeOf, zip } from "../zip";
import { type Chunk, ChunkReceiver } from "./chunk-receiver";
import { isError } from "./errors";
import type { ControlStream } from "./link";
import type { ReconnectKey } from "./messages";
import {
  type Control,
  insistPossibleSize,
  type Missing,
  missingBytes,
  type Offer,
  ProtocolError,
} from "./messages";
import { randomId } from "./random";
import { cleanPath, FolderSaver, FreeNames, settleUnfinished, whileSaving } from "./save";
import { type End, prove, Session } from "./session";
import { freeSpace, PageFullError, type TooLarge } from "./space";
import {
  DOWNLOADED_AFTER,
  type SavedFile,
  StorageError,
  type Store,
  type TransferRecord,
} from "./store";
import { TryGuard } from "./try-guard";

const PARALLEL_SAVES = 4;

const JOIN_AFTER = 300;

const TRY_AGAIN_AFTER = 1000;
/** Shorter waits are nobody's concern. */
const SAY_AFTER = 2000;

const sleep = (time: number) => new Promise((resolve) => setTimeout(resolve, time));

export type Download = (content: Blob, name: string) => () => void;

const WAITS_FOR_SPACE =
  "Waiting a moment until the browser has freed the space of what was deleted. Then it goes on.";

/** Never right after reading the pieces: that is when Chrome is most likely to end the page. */
async function joined(pieces: Blob[]): Promise<Blob> {
  const [first] = pieces;
  if (first && pieces.length === 1) return first;
  await sleep(JOIN_AFTER);
  return new Blob(pieces);
}

export class Receiving extends Session {
  readonly direction = "receive";
  reconnectKey: ReconnectKey;
  /** The person said yes since this page was opened. */
  accepted = false;
  /** New tries after that. The number of the last one is shown if this page reloads and asks again. */
  readonly tries = new TryGuard();
  private chunks: ChunkReceiver | null = null;
  private folder: FolderSaver | null = null;
  /** Chunks still to come, by file. */
  private readonly remaining = new Map<number, number>();
  private readonly toSave: number[] = [];
  private readonly givenToSave = new Set<number>();
  private readonly savers = new Set<Promise<void>>();
  readonly owner = randomId();
  /** The hash of the file list. */
  private readonly transfer: string;
  /** Who worked on it before. Removing a declined offer also removes what that try stored. */
  private earlier: Promise<TransferRecord | null> = Promise.resolve(null);
  private finishing: Promise<void> | null = null;
  private storedNow = 0;
  private releaseDownload = () => {};
  /** What went to the browser's downloads. */
  private arrived: { content: Blob; name: string } | null = null;
  private freeingCopy: ReturnType<typeof setTimeout> | undefined;
  private bytesHeld = 0;
  private hasTooLittleSpace = false;

  constructor(
    id: string,
    peer: { id: string; name: string },
    offer: Offer,
    private readonly store: Store,
    private readonly download: Download,
    /** Known when the sender proved that it is continuing. */
    knownKey: ReconnectKey | null,
    changed: () => void,
  ) {
    super(id, peer, offer.label, offer.files, changed);
    this.transfer = offer.transfer;
    this.reconnectKey = offer.reconnect ?? knownKey ?? { tag: randomId(), secret: randomId() };
    this.stage = "waiting";
  }

  protected get numberMissing() {
    return this.checkNumber === null; // it is made before the person is asked
  }

  protected override get savedTo() {
    if (!this.accepted) return null;
    return this.folder ? "folder" : "downloads";
  }

  protected override get lacksSpace() {
    return this.hasTooLittleSpace || this.reason === "full" || this.reason === "storage";
  }

  protected override get held() {
    return this.ended ? this.bytesHeld : 0;
  }

  /** How much space there is here is told only to someone whose files the person wanted. */
  protected override get goodbye(): Control {
    return this.accepted ? super.goodbye : { type: "cancel", reason: this.reason };
  }

  /** Shows the offer and what of it is already here. */
  async ask(control: ControlStream): Promise<void> {
    this.checkNumber = control.checkNumber;
    this.earlier = this.store.transfer(this.id).catch(() => null);
    this.background(this.showArrived().then(() => this.judgeSpace()));
    await this.converse(control);
  }

  /** The same sender is back, after the offer was accepted earlier. A new try has a new key. */
  async continue(control: ControlStream, newKey?: ReconnectKey): Promise<void> {
    this.checkNumber = control.checkNumber;
    if (newKey) {
      this.control?.send({ type: "cancel" }); // to the earlier try, if it is on another tab
      this.reconnectKey = newKey;
    }
    if (this.stage === "saving" || this.stage === "done") {
      // The sender forgets the earlier key once it hears the answer. Saving goes on without this.
      await this.store.changeKey(this.id, this.keyRecord, this.owner).catch(() => {});
      control.send(await this.acceptance(control, []));
      if (this.status === "saving") {
        await this.converse(control);
        return;
      }
      control.send(this.stage === "done" ? { type: "done" } : this.goodbye);
      control.close();
    } else if (this.ended) {
      control.send(this.goodbye);
      control.close();
    } else {
      this.background(this.begin(control));
      await this.converse(control);
    }
  }

  async accept(folder?: FileSystemDirectoryHandle): Promise<void> {
    if (this.stage !== "waiting" || !this.control) return;
    try {
      insistPossibleSize(this.files);
    } catch (error) {
      this.fail(error);
      return;
    }
    this.accepted = true;
    if (folder) this.folder = new FolderSaver(folder);
    this.setStage("connecting");
    this.background(this.begin(this.control));
  }

  /** The same files were accepted there. */
  leaveToOtherTab(): void {
    if (this.stage === "reconnecting") this.end("failed", "This goes on in another tab.");
  }

  /**
   * The person accepted the same files from a device of the same name, from the beginning. That is
   * no proof, so what arrived stays here until the person deletes it.
   */
  giveWayTo({ transfer, peer }: Receiving): void {
    if (this.stage !== "reconnecting") return;
    if (transfer !== this.transfer || peer.name !== this.peer.name) return;
    const again = `${peer.name} sent the same files again, from the beginning. This earlier try is not needed any more.`;
    this.end("cancelled", again);
  }

  decline(): void {
    if (this.stage !== "waiting") return;
    this.control?.send({ type: "decline" });
    this.end("declined");
  }

  /** The person may have missed or refused the browser's question about the first time. */
  downloadAgain(): void {
    if (!this.arrived) return;
    const releaseEarlier = this.releaseDownload;
    const release = this.download(this.arrived.content, this.arrived.name);
    this.releaseDownload = () => {
      releaseEarlier();
      release();
    };
    this.freeCopyLater();
  }

  /** After this, nothing here touches the stored chunks any more. */
  async stop(): Promise<void> {
    this.cancel();
    await this.chunks?.settled();
    await Promise.all(this.savers);
    await this.finishing;
  }

  async dismiss(isBusyElsewhere: (owner: string) => Promise<boolean>): Promise<void> {
    clearTimeout(this.freeingCopy);
    await this.stop();
    this.letGo();
    await this.free(isBusyElsewhere);
  }

  /** Deletes what is stored of it. Pieces that another tab still counts on stay. */
  async free(isBusyElsewhere: (owner: string) => Promise<boolean>): Promise<void> {
    await this.stop();
    const earlier = await this.earlier;
    if (earlier && !(await isBusyElsewhere(earlier.owner))) {
      await this.store.forget(this.id, earlier.owner);
    }
    await this.store.forget(this.id, this.owner);
    await this.countHeld();
  }

  /**
   * While the person is asked: whether the browser has space for it. If not, and no folder can be
   * chosen instead, there is nothing to ask, and both devices say so.
   */
  async judgeSpace(): Promise<void> {
    if (this.stage !== "waiting") return;
    const missing = this.size - this.transferred;
    const tooLarge = await this.lack(missing);
    const largest = this.files.reduce((most, { size }) => Math.max(most, size), 0);
    const fitsInFolder = "showDirectoryPicker" in globalThis && !(await this.lack(largest));
    if (this.stage !== "waiting") return;
    if (tooLarge && !fitsInFolder) return this.fail(new PageFullError(tooLarge));
    this.hasTooLittleSpace = tooLarge !== null;
    this.setStage(
      "waiting",
      tooLarge && `${new PageFullError(tooLarge).message} A folder you choose now can take it.`,
    );
  }

  override fail(error: unknown): void {
    if (this.ended) return;
    const isPageFull = !this.folder && isError(error) && error.name === "QuotaExceededError";
    if (isPageFull && !(error instanceof PageFullError && error.tooLarge)) {
      // The browser said before that there is more, so what arrived is the better number.
      super.fail(new PageFullError({ needed: this.size, space: this.transferred }));
    } else super.fail(error);
  }

  protected override end(stage: End, message?: string | null): void {
    super.end(stage, message);
    this.countHeld();
  }

  protected handle(message: Control): void {
    switch (message.type) {
      case "pause":
      case "resume":
        this.setPaused(message.type === "pause");
        break;
      case "cancel":
        this.end("cancelled");
        break;
      default:
        throw new ProtocolError();
    }
  }

  protected lost(): void {
    if (this.stage === "waiting") {
      this.end("failed", `${this.peer.name} is no longer connected.`);
    } else if (this.stage !== "saving") {
      this.setStage("reconnecting");
    }
  }

  private async begin(control: ControlStream): Promise<void> {
    await this.chunks?.settled();
    // The last chunk may have been stored just now, without a connection.
    if (this.stage === "saving") control.send(await this.acceptance(control, []));
    if (this.stage === "saving" || this.ended) return;
    this.storedNow = 0;
    // First take over, then look: from now on nobody else deletes what is here.
    await this.whenFree(() =>
      this.store.putTransfer({
        id: this.id,
        ...this.keyRecord,
        owner: this.owner,
        updated: Date.now(),
        downloaded: false,
        about: {
          label: this.label,
          from: this.peer.name,
          files: this.files.length,
          size: this.size,
          sizes: this.files.map(({ size }) => size),
        },
      }),
    );
    if (this.folder) await settleUnfinished(this.store, this.id, this.owner, this.folder);
    const missing = await this.findMissing();
    const acceptance = await this.acceptance(control, missing);
    if (this.control !== control) return;

    this.transferred = this.size - missingBytes(missing, this.files);
    const tooLarge = await this.lack(this.neededFor(missing));
    if (this.control !== control) return;
    if (tooLarge) throw new PageFullError(tooLarge);
    this.hasTooLittleSpace = false;
    this.remaining.clear();
    for (const [file, chunks] of missing) this.remaining.set(file, chunks.length);
    const chunks = new ChunkReceiver(this.files, missing, {
      store: (chunks) => this.whenFree(() => this.store.putChunks(this.id, chunks)),
      onStored: (chunks) => this.onStored(chunks),
      onDamaged: ({ file, chunk }) => this.control?.send({ type: "resend", file, chunk }),
      onError: (error) => this.fail(error),
    });
    this.chunks = chunks;
    control.link.onData = (bytes) => {
      if (this.control !== control) return;
      try {
        chunks.receive(bytes);
      } catch (error) {
        this.fail(error);
      }
    };
    this.setStage("active");
    control.send(acceptance);
    if (this.paused) control.send({ type: "pause" });
    if (this.folder) for (const file of this.files.keys()) this.saveIfComplete(file);
    if (this.remaining.size === 0) this.allStored();
  }

  /** Bytes to store here before any can go. Files in a chosen folder go as soon as they are whole. */
  private neededFor(missing: Missing): number {
    if (!this.folder) return missingBytes(missing, this.files);
    return missing.reduce((most, one) => Math.max(most, missingBytes([one], this.files)), 0);
  }

  /** Null when it fits, as far as the browser says. */
  private async lack(needed: number): Promise<TooLarge | null> {
    let free = await freeSpace();
    const began = Date.now();
    while (free !== null && needed > free && this.store.spaceToCome.isWorthWaiting && !this.ended) {
      this.sayWaiting(began);
      await sleep(TRY_AGAIN_AFTER);
      free = await freeSpace();
    }
    this.sayWaiting(null);
    if (free === null || needed <= free) return null;
    // Counted with what is here, as people know the size of the whole.
    return this.folder
      ? { needed, space: free }
      : { needed: needed + this.transferred, space: free + this.transferred };
  }

  /** What was deleted just now may still take its space, so a full page is not the end yet. */
  private async whenFree(write: () => Promise<void>): Promise<void> {
    const began = Date.now();
    while (true) {
      const mayBeFreed = this.store.spaceToCome.isWorthWaiting;
      try {
        await write();
        return this.sayWaiting(null);
      } catch (error) {
        const isFull = isError(error) && error.name === "QuotaExceededError";
        if (!isFull || !mayBeFreed || this.ended) throw error;
        this.sayWaiting(began);
        await sleep(TRY_AGAIN_AFTER);
        // Everything was deleted meanwhile, and another write would bring some of it back.
        if (this.ended) throw error;
      }
    }
  }

  private sayWaiting(since: number | null): void {
    if (this.stage !== "connecting" && this.stage !== "active") return;
    if (since !== null && Date.now() - since < SAY_AFTER) return;
    const message = since === null ? null : WAITS_FOR_SPACE;
    if (this.message === message) return;
    this.message = message;
    this.changed();
    this.tellStored();
  }

  private tellStored(): void {
    const waits = this.message === WAITS_FOR_SPACE ? "space" : undefined;
    this.control?.send({ type: "stored", bytes: this.storedNow, waits });
  }

  private async countHeld(): Promise<void> {
    await this.chunks?.settled().catch(() => {});
    await Promise.all(this.savers);
    this.bytesHeld = await this.store.heldBytes(this.id).catch(() => 0);
    this.changed();
  }

  /** The browser frees the space only when nothing here refers to it. */
  private letGo(): void {
    this.releaseDownload();
    this.releaseDownload = () => {};
    this.arrived = null;
  }

  /** The browser has long made its own file by then. */
  private freeCopyLater(): void {
    clearTimeout(this.freeingCopy);
    this.freeingCopy = setTimeout(() => {
      this.letGo();
      this.store
        .forget(this.id, this.owner)
        .then(() => this.countHeld())
        .catch(() => {}); // the next start of the page tries again
    }, DOWNLOADED_AFTER);
  }

  private get keyRecord() {
    return { reconnect: this.reconnectKey, checkNumber: this.checkNumber };
  }

  private async acceptance(control: ControlStream, missing: Missing): Promise<Control> {
    const proof = await prove(this.reconnectKey.secret, "receiver", control);
    return { type: "accept", missing, reconnect: this.reconnectKey, proof };
  }

  /** Counts only what is here: the sizes in the offer may be invented. */
  private async showArrived(): Promise<void> {
    const { chunks } = await this.store.arrived(this.id);
    if (this.stage !== "waiting") return;
    for (const [file, here] of chunks) {
      const size = this.files[file]?.size ?? 0;
      for (const chunk of here) this.transferred += chunkLength(size, chunk);
    }
    this.changed();
  }

  private async findMissing(): Promise<Missing> {
    const { saved, chunks } = await this.store.arrived(this.id);
    const missing: Missing = [];
    // Without a folder this time, files saved earlier are needed again.
    if (this.folder) await this.findSaved(this.folder, saved);
    this.files.forEach(({ size }, file) => {
      if (this.givenToSave.has(file)) return;
      const here = chunks.get(file);
      const gaps: number[] = [];
      for (let chunk = 0; chunk < chunkCount(size); chunk++) {
        if (!here?.has(chunk)) gaps.push(chunk);
      }
      if (gaps.length > 0) missing.push([file, gaps]);
    });
    return missing;
  }

  /** Files that an earlier try saved in the folder chosen now, and that are still there. */
  private async findSaved(folder: FolderSaver, saved: SavedFile[]): Promise<void> {
    await Promise.all(
      saved.map(async (one) => {
        const whole = one.size === this.files[one.file]?.size;
        if (whole && (await folder.has(one))) this.givenToSave.add(one.file);
      }),
    );
  }

  private onStored(chunks: Chunk[]): void {
    for (const { file, data } of chunks) {
      this.storedNow += data.length;
      this.transferred += data.length;
      const left = (this.remaining.get(file) ?? 0) - 1;
      if (left > 0) {
        this.remaining.set(file, left);
        continue;
      }
      this.remaining.delete(file);
      if (this.folder) this.saveIfComplete(file);
    }
    this.tellStored();
    if (this.remaining.size === 0 && this.stage !== "saving" && !this.ended) this.allStored();
  }

  private allStored(): void {
    this.setStage("saving");
    this.finishing = this.finish().catch((error) => this.fail(error));
  }

  /** The sender hears "done" only when the files are where they should be. */
  private async finish(): Promise<void> {
    if (this.folder) {
      await Promise.all([...this.savers, this.saveFiles()]);
      if (this.ended) return;
      await this.store.forget(this.id, this.owner);
    } else {
      const { content, name } = await this.collect();
      if (this.ended) return;
      this.arrived = { content, name };
      this.releaseDownload = this.download(content, name);
      await this.store.markDownloaded(this.id, this.owner);
      this.bytesHeld = this.size;
      this.freeCopyLater();
    }
    if (this.ended) return;
    this.control?.send({ type: "done" });
    this.end("done");
  }

  /** The one file, or a zip of several. */
  private async collect(): Promise<{ content: Blob; name: string }> {
    const [first] = this.files;
    if (first && this.files.length === 1) {
      const pieces = await this.arrivedFile(0);
      const content = await joined(pieces);
      return { content, name: cleanPath(first.path).split("/").pop() ?? "" };
    }
    const names = new FreeNames();
    const entries = [];
    for (const [file, { path, modified }] of this.files.entries()) {
      const pieces = await this.arrivedFile(file);
      entries.push({ path: names.take(cleanPath(path)), modified, pieces });
    }
    return { content: await zip(entries), name: `${this.label.replace(/[/\\]/g, "_")}.zip` };
  }

  /** Never hands over a file that is not whole, whatever happened to the storage. */
  private async arrivedFile(file: number): Promise<Blob[]> {
    const pieces = await this.store.pieces(this.id, file);
    if (sizeOf(pieces) !== this.files[file]?.size) {
      throw new StorageError(
        null,
        "Part of what arrived is gone from this browser. Send the same files again.",
      );
    }
    return pieces;
  }

  private saveIfComplete(file: number): void {
    if (this.remaining.has(file) || this.givenToSave.has(file)) return;
    this.givenToSave.add(file);
    this.toSave.push(file);
    if (this.savers.size === PARALLEL_SAVES) return;
    const saver = this.saveFiles().finally(() => this.savers.delete(saver));
    this.savers.add(saver);
  }

  private async saveFiles(): Promise<void> {
    try {
      while (!this.ended) {
        const file = this.toSave.shift();
        const path = file !== undefined && this.files[file]?.path;
        if (!path) return;
        const { folder } = this;
        if (!folder) return;
        const pieces = await this.arrivedFile(file);
        await whileSaving(this.id, async () => {
          const place = await folder.save(path, pieces, (noted) =>
            this.store.markUnfinished(this.id, { file, ...noted }, this.owner),
          );
          await this.store.markSaved(this.id, { file, ...place }, this.owner);
        });
      }
    } catch (error) {
      this.fail(error);
    }
  }
}
