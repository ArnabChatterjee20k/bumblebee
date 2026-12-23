import { chunkCount } from "../chunk";
import { zip } from "../zip";
import { type Chunk, ChunkReceiver } from "./chunk-receiver";
import type { ControlStream } from "./link";
import type { ReconnectKey } from "./messages";
import { type Control, type Missing, missingBytes, type Offer, ProtocolError } from "./messages";
import { randomId } from "./random";
import { cleanPath, FolderSaver, FreeNames } from "./save";
import { prove, Session } from "./session";
import type { Store } from "./store";

const PARALLEL_SAVES = 4;

export type Download = (content: Blob, name: string) => () => void;

export class Receiving extends Session {
  readonly direction = "receive";
  /** The person said yes since this page was opened. */
  accepted = false;
  private chunks: ChunkReceiver | null = null;
  private folder: FolderSaver | null = null;
  /** Chunks still to come, by file. */
  private readonly remaining = new Map<number, number>();
  private readonly toSave: number[] = [];
  private readonly givenToSave = new Set<number>();
  private readonly savers = new Set<Promise<void>>();
  private readonly owner = randomId();
  private finishing: Promise<void> | null = null;
  /** Stored before this connection opened, and since. */
  private storedBefore = 0;
  private storedNow = 0;
  private releaseDownload = () => {};

  constructor(
    id: string,
    peer: { id: string; name: string },
    offer: Offer,
    private readonly store: Store,
    private readonly download: Download,
    readonly reconnectKey: ReconnectKey,
    changed: () => void,
  ) {
    super(id, peer, offer.label, offer.files, changed);
    this.stage = "waiting";
  }

  /** Shows the offer and what of it is already here. */
  async ask(control: ControlStream): Promise<void> {
    this.background(
      this.findMissing().then((missing) => {
        if (this.stage !== "waiting") return;
        this.transferred = this.size - missingBytes(missing, this.files);
        this.changed();
      }),
    );
    await this.converse(control);
  }

  /** The same sender is back, after the offer was accepted earlier. */
  async continue(control: ControlStream): Promise<void> {
    if (this.stage === "saving" || this.stage === "done") {
      control.send(await this.acceptance(control, []));
      if (this.status === "saving") {
        await this.converse(control);
        return;
      }
      control.send({ type: this.stage === "done" ? "done" : "cancel" });
      control.close();
    } else if (this.ended) {
      control.send({ type: "cancel" });
      control.close();
    } else {
      this.background(this.begin(control));
      await this.converse(control);
    }
  }

  async accept(folder?: FileSystemDirectoryHandle): Promise<void> {
    if (this.stage !== "waiting" || !this.control) return;
    this.accepted = true;
    if (folder) this.folder = new FolderSaver(folder);
    this.setStage("connecting");
    this.background(this.begin(this.control));
  }

  decline(): void {
    if (this.stage !== "waiting") return;
    this.control?.send({ type: "decline" });
    this.end("declined");
  }

  /** After this, nothing here touches the stored chunks any more. */
  async stop(): Promise<void> {
    this.cancel();
    await this.chunks?.settled();
    await Promise.all(this.savers);
    await this.finishing;
  }

  async dismiss(): Promise<void> {
    await this.stop();
    this.releaseDownload();
    await this.store.forget(this.id, this.owner);
  }

  /** A chunk can take seconds on a slow network, so both sides also see it coming in. */
  override measure(): void {
    if (this.status === "active" && this.chunks) {
      const bytes = this.storedNow + this.chunks.arriving;
      this.transferred = this.storedBefore + bytes;
      this.control?.send({ type: "received", bytes });
    }
    super.measure();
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
    // First take over, then look: from now on nobody else deletes what is here.
    await this.remember({ downloaded: false });
    const missing = await this.findMissing();
    const acceptance = await this.acceptance(control, missing);
    if (this.control !== control) return;

    this.storedBefore = this.size - missingBytes(missing, this.files);
    this.transferred = this.storedBefore;
    this.storedNow = 0;
    this.remaining.clear();
    for (const [file, chunks] of missing) this.remaining.set(file, chunks.length);
    const chunks = new ChunkReceiver(this.files, missing, control.link.lanes, {
      store: (chunks) => this.store.putChunks(this.id, chunks),
      onStored: (chunks) => this.onStored(chunks),
      onDamaged: ({ file, chunk }) => this.control?.send({ type: "resend", file, chunk }),
      onError: (error) => this.fail(error),
    });
    this.chunks = chunks;
    control.link.onData = (lane, bytes) => {
      if (this.control !== control) return;
      try {
        chunks.receive(lane, bytes);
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

  private remember({ downloaded }: { downloaded: boolean }): Promise<void> {
    const { id, reconnectKey: reconnect, owner } = this;
    return this.store.putTransfer({ id, reconnect, owner, downloaded, updated: Date.now() });
  }

  private async acceptance(control: ControlStream, missing: Missing): Promise<Control> {
    const proof = await prove(this.reconnectKey.secret, "receiver", control);
    return { type: "accept", missing, proof };
  }

  private async findMissing(): Promise<Missing> {
    const { saved, chunks } = await this.store.arrived(this.id);
    const missing: Missing = [];
    this.files.forEach(({ size }, file) => {
      // Without a folder this time, files saved earlier are needed again.
      if (this.folder && saved.has(file)) {
        this.givenToSave.add(file);
        return;
      }
      const here = chunks.get(file);
      const gaps: number[] = [];
      for (let chunk = 0; chunk < chunkCount(size); chunk++) {
        if (!here?.has(chunk)) gaps.push(chunk);
      }
      if (gaps.length > 0) missing.push([file, gaps]);
    });
    return missing;
  }

  private onStored(chunks: Chunk[]): void {
    for (const { file, data } of chunks) {
      this.storedNow += data.length;
      const left = (this.remaining.get(file) ?? 0) - 1;
      if (left > 0) {
        this.remaining.set(file, left);
        continue;
      }
      this.remaining.delete(file);
      if (this.folder) this.saveIfComplete(file);
    }
    this.transferred = this.storedBefore + this.storedNow + (this.chunks?.arriving ?? 0);
    this.control?.send({ type: "stored", bytes: this.storedNow });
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
      this.releaseDownload = this.download(content, name);
      await this.remember({ downloaded: true });
    }
    if (this.ended) return;
    this.transferred = this.size;
    this.control?.send({ type: "done" });
    this.end("done");
  }

  /** The one file, or a zip of several. */
  private async collect(): Promise<{ content: Blob; name: string }> {
    const [first] = this.files;
    if (first && this.files.length === 1) {
      const content = await this.arrivedFile(0);
      return { content, name: cleanPath(first.path).split("/").pop() ?? "" };
    }
    const names = new FreeNames();
    const entries = [];
    for (const [file, { path, modified }] of this.files.entries()) {
      const content = await this.arrivedFile(file);
      entries.push({ path: names.take(cleanPath(path)), modified, content });
    }
    return { content: await zip(entries), name: `${this.label.replace(/[/\\]/g, "_")}.zip` };
  }

  /** Never hands over a file that is not whole, whatever happened to the storage. */
  private async arrivedFile(file: number): Promise<Blob> {
    const content = await this.store.file(this.id, file);
    if (content.size !== this.files[file]?.size) {
      throw new Error("Part of what arrived is gone from this browser. Send the same files again.");
    }
    return content;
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
        await this.folder?.save(path, await this.arrivedFile(file));
        await this.store.markSaved(this.id, file, this.owner);
      }
    } catch (error) {
      this.fail(error);
    }
  }
}
