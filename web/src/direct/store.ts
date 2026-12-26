import { chunkLength } from "../chunk";
import { sizeOf } from "../zip";
import type { Chunk } from "./chunk-receiver";
import type { ReconnectKey } from "./messages";
import { PageFullError, SpaceToCome, usedSpace } from "./space";

const DAY = 24 * 60 * 60 * 1000;
const ABANDONED_AFTER = 7 * DAY;
/** The browser may still be copying a download out of our storage. */
export const DOWNLOADED_AFTER = DAY / 24;
const UNUSED_ROOM_AFTER = DAY;
const SENDING = "sending";

export interface Room {
  room: string;
  created: number;
  /** Someone else has been in it. */
  used: boolean;
}

/** Proves to the receiver that a later try comes from the same device. */
export interface SendingKey extends ReconnectKey {
  transfer: string;
  created: number;
}

export interface TransferRecord {
  id: string;
  reconnect: ReconnectKey;
  /** From the connection on which the key was told. */
  checkNumber?: string | null;
  updated: number;
  downloaded: boolean;
  /** What to show after a reload. An earlier version did not store it. */
  about?: {
    label: string;
    from: string;
    files: number;
    size: number;
    /** Of each file. An earlier version did not store it. */
    sizes?: number[];
  };
  /**
   * The try that works on it, on any tab. Only this one may delete stored chunks, or it would take
   * them away from a newer try that counts on them.
   */
  owner: string;
}

/**
 * A file in a folder the person chose, by what can be checked there. The folder itself can't be
 * kept: Chrome 153 crashes when a private window reads it back from the database.
 */
export interface SavedFile {
  file: number;
  path: string;
  size: number;
  modified: number;
  /**
   * Noted before the file is there, so a closed page never leaves one that nobody knows. It may be
   * missing, empty or whole.
   */
  unfinished?: boolean;
}

/** What has arrived: whole files in a folder, and chunks by file. */
export interface Arrived {
  saved: SavedFile[];
  chunks: Map<number, Set<number>>;
}

/** What the browser still holds of a transfer that no page works on. */
export interface StoredFiles {
  id: string;
  label: string;
  /** Null when an earlier version stored it. */
  from: string | null;
  files: number;
  size: number;
  /** Including what was saved in a folder. */
  arrived: number;
  /** The space it takes in the browser. */
  bytes: number;
  /** It went to the downloads, and this is a copy. */
  downloaded: boolean;
  updated: number;
  owner: string;
}

/** The browser could not read or write. Chrome 153 also says it like this when the disk is full. */
export class StorageError extends Error {
  constructor(
    cause?: unknown,
    message = "This device can’t store anything right now. Its disk may be full: free some up and send the same files again.",
  ) {
    super(message, { cause });
  }
}

/** Errors from a frame are not of this page's `Error`. */
const isFull = (error: unknown) => (error as Error | null)?.name === "QuotaExceededError";

/**
 * What direct mode remembers in IndexedDB. A chunk's presence is the record that it arrived, so
 * data and progress cannot disagree.
 */
export class Store {
  private database: Promise<IDBDatabase> | null = null;
  private isCutOff = false;
  private frame: HTMLIFrameElement | null = null;

  /** The browser closed the database by itself, and may have deleted it. */
  onClosed = () => {};
  /** What was deleted is free now. */
  onFree = () => {};
  readonly spaceToCome = new SpaceToCome(() => this.onFree());

  constructor(readonly name = "bumblebee-direct") {}

  async setting(key: string): Promise<string | null> {
    return (await this.read<string | undefined>("settings", (s) => s.get(key))) ?? null;
  }

  setSetting(key: string, value: string | null): Promise<void> {
    return this.write(["settings"], (store) => {
      if (value === null) store("settings").delete(key);
      else store("settings").put(value, key);
    });
  }

  async sendingKeys(transfer: string): Promise<SendingKey[]> {
    const keys = await this.read<SendingKey[] | undefined>("settings", (s) => s.get(SENDING));
    return (keys ?? []).filter((key) => key.transfer === transfer);
  }

  async keepSendingKey(transfer: string, { tag, secret }: ReconnectKey): Promise<void> {
    const created = Date.now();
    await this.changeSendingKeys((keys) => [
      ...keys.filter((key) => isRecent(key, created)),
      { transfer, tag, secret, created },
    ]);
  }

  async forgetSendingKey(tag: string): Promise<void> {
    await this.changeSendingKeys((keys) => keys.filter((key) => key.tag !== tag));
  }

  rooms(): Promise<Room[]> {
    return this.read("rooms", (s) => s.getAll());
  }

  putRoom(room: Room): Promise<void> {
    return this.write(["rooms"], (store) => store("rooms").put(room));
  }

  deleteRooms(rooms: string[]): Promise<void> {
    return this.write(["rooms"], (store) => {
      for (const room of rooms) store("rooms").delete(room);
    });
  }

  async transfer(id: string): Promise<TransferRecord | null> {
    return (await this.read<TransferRecord | undefined>("transfers", (s) => s.get(id))) ?? null;
  }

  transfers(): Promise<TransferRecord[]> {
    return this.read("transfers", (s) => s.getAll());
  }

  putTransfer(record: TransferRecord): Promise<void> {
    return this.write(["transfers"], (store) => store("transfers").put(record));
  }

  changeKey(
    id: string,
    key: Pick<TransferRecord, "reconnect" | "checkNumber">,
    owner: string,
  ): Promise<void> {
    return this.writeAsOwner(id, owner, (store, record) =>
      store("transfers").put({ ...record, ...key }),
    );
  }

  async arrived(id: string): Promise<Arrived> {
    const saved = await this.savedFiles(id);
    const keys = await this.read("chunks", (s) => s.getAllKeys(within(id)));
    const chunks = new Map<number, Set<number>>();
    for (const [, file, chunk] of keys as [string, number, number][]) {
      const known = chunks.get(file);
      if (known) known.add(chunk);
      else chunks.set(file, new Set([chunk]));
    }
    return { saved: saved.filter(({ unfinished }) => !unfinished), chunks };
  }

  /** Everything that takes space here. */
  async storedFiles(): Promise<StoredFiles[]> {
    const found: StoredFiles[] = [];
    for (const { id, about, downloaded, updated, owner } of await this.transfers()) {
      const bytes = await this.heldBytes(id);
      if (bytes === 0) continue;
      const { saved, chunks } = await this.arrived(id);
      const arrived = bytes + sizeOf(saved);
      found.push({
        ...{ label: "Files from before", from: null, files: chunks.size, size: arrived },
        ...(about && {
          ...{ label: about.label, from: about.from, files: about.files, size: about.size },
        }),
        ...{ id, arrived, bytes, downloaded, updated, owner },
      });
    }
    return found;
  }

  /** The space a transfer takes here. */
  async heldBytes(id: string): Promise<number> {
    const sizes = (await this.transfer(id))?.about?.sizes;
    // Refers to the pieces without loading them, but keeps their space from being freed for a while.
    if (!sizes) return sizeOf(await this.read<Blob[]>("chunks", (s) => s.getAll(within(id))));
    const { chunks } = await this.arrived(id);
    let bytes = 0;
    for (const [file, here] of chunks) {
      for (const chunk of here) bytes += chunkLength(sizes[file] ?? 0, chunk);
    }
    return bytes;
  }

  /** Only while the transfer is recorded: without the record nobody would ever delete them. */
  async putChunks(id: string, chunks: Chunk[]): Promise<void> {
    let isRecorded = false;
    await this.write(["transfers", "chunks"], (store) => {
      const request = store("transfers").getKey(id);
      request.onsuccess = () => {
        isRecorded = request.result !== undefined;
        if (!isRecorded) return;
        for (const { file, chunk, data } of chunks) {
          store("chunks").put(new Blob([data]), [id, file, chunk]);
        }
      };
    });
    if (!isRecorded) throw new StorageError();
    this.spaceToCome.stored(chunks.reduce((sum, { data }) => sum + data.length, 0));
  }

  /**
   * Refers to the stored chunks without loading them. Use them as they are: now and then Chrome 159
   * ends the page when a new Blob is made from these, also with `slice`. One for each of 10,000
   * files ended it half of the time, so a transfer makes one at most.
   */
  pieces(id: string, file: number): Promise<Blob[]> {
    return this.read("chunks", (s) => s.getAll(within(id, file)));
  }

  /** Files that nobody finished if no page is saving now. */
  async unfinished(id: string): Promise<SavedFile[]> {
    return (await this.savedFiles(id)).filter(({ unfinished }) => unfinished);
  }

  markUnfinished(id: string, file: SavedFile, owner: string): Promise<void> {
    return this.writeAsOwner(id, owner, (store) => {
      store("saved").put({ ...file, unfinished: true }, [id, file.file]);
    });
  }

  /** The file is safe in the chosen folder, so its chunks can go. */
  markSaved(id: string, saved: SavedFile, owner: string): Promise<void> {
    return this.writeAsOwner(id, owner, (store) => {
      store("saved").put(saved, [id, saved.file]);
      store("chunks").delete(within(id, saved.file));
    });
  }

  markDownloaded(id: string, owner: string): Promise<void> {
    return this.writeAsOwner(id, owner, (store, record) =>
      store("transfers").put({ ...record, updated: Date.now(), downloaded: true }),
    );
  }

  async forget(id: string, owner: string): Promise<void> {
    const bytes = await this.heldBytes(id).catch(() => 0);
    const used = bytes > 0 ? await usedSpace() : null;
    let isDeleted = false;
    await this.writeAsOwner(id, owner, (store) => {
      isDeleted = true;
      store("transfers").delete(id);
      store("saved").delete(within(id));
      store("chunks").delete(within(id));
    });
    if (isDeleted && bytes > 0) this.spaceToCome.deleted(bytes, used);
  }

  async cleanUp(now = Date.now()): Promise<void> {
    await this.changeSendingKeys((keys) => keys.filter((key) => isRecent(key, now)));
    for (const { id, updated, downloaded, owner } of await this.transfers()) {
      if (now - updated > (downloaded ? DOWNLOADED_AFTER : ABANDONED_AFTER))
        await this.forget(id, owner);
    }
    const unused = (await this.rooms()).filter(
      (r) => !r.used && now - r.created > UNUSED_ROOM_AFTER,
    );
    await this.deleteRooms(unused.map((r) => r.room));
  }

  private async savedFiles(id: string): Promise<SavedFile[]> {
    const saved = await this.read<(SavedFile | true)[]>("saved", (s) => s.getAll(within(id)));
    // An earlier version stored only `true`. That can't be checked, so those files come again.
    return saved.filter((one) => one !== true);
  }

  /** Reads and writes in one transaction, so no other tab gets in between. */
  private changeSendingKeys(change: (keys: SendingKey[]) => SendingKey[]): Promise<void> {
    return this.write(["settings"], (store) => {
      const settings = store("settings");
      const request: IDBRequest<SendingKey[] | undefined> = settings.get(SENDING);
      request.onsuccess = () => settings.put(change(request.result ?? []), SENDING);
    });
  }

  private open(): Promise<IDBDatabase> {
    this.database ??= new Promise((resolve, reject) => {
      const request = this.factory().open(this.name, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        database.createObjectStore("settings");
        database.createObjectStore("rooms", { keyPath: "room" });
        database.createObjectStore("transfers", { keyPath: "id" });
        database.createObjectStore("saved"); // [transfer, file]
        database.createObjectStore("chunks"); // [transfer, file, chunk]
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        this.isCutOff = request.error?.name === "UnknownError";
        reject(request.error);
      };
    });
    const opening = this.database;
    opening.then(
      (database) => {
        database.onclose = () => {
          this.forgetDatabase(opening);
          this.onClosed();
        };
      },
      () => this.forgetDatabase(opening), // so the next one tries again
    );
    return opening;
  }

  /**
   * After the disk was full, Chrome 159 refuses this page the storage until it is reloaded, even
   * when there is room again. A new frame in the page is let in, unless the disk is still full.
   */
  private factory(): IDBFactory {
    if (this.isCutOff) {
      this.frame?.remove();
      this.frame = document.createElement("iframe");
      this.frame.hidden = true;
      document.body.append(this.frame);
    }
    return this.frame?.contentWindow?.indexedDB ?? indexedDB;
  }

  private forgetDatabase(opened: Promise<IDBDatabase>): void {
    if (this.database === opened) this.database = null;
  }

  private async transaction(names: string[], mode: IDBTransactionMode): Promise<IDBTransaction> {
    const opened = this.open();
    const database = await opened;
    try {
      return database.transaction(names, mode);
    } catch {
      // The browser closes it when the disk is full, and may have deleted what was in it.
      this.forgetDatabase(opened);
      return (await this.open()).transaction(names, mode);
    }
  }

  private async read<T>(name: string, ask: (store: IDBObjectStore) => IDBRequest): Promise<T> {
    try {
      const transaction = await this.transaction([name], "readonly");
      return await new Promise((resolve, reject) => {
        const request = ask(transaction.objectStore(name));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } catch (error) {
      throw new StorageError(error);
    }
  }

  /** Checks and changes in one transaction, so no other tab gets in between. */
  private writeAsOwner(
    id: string,
    owner: string,
    change: (store: (name: string) => IDBObjectStore, record: TransferRecord) => void,
  ): Promise<void> {
    return this.write(["transfers", "saved", "chunks"], (store) => {
      const request: IDBRequest<TransferRecord | undefined> = store("transfers").get(id);
      request.onsuccess = () => {
        if (request.result?.owner === owner) change(store, request.result);
      };
    });
  }

  private async write(
    names: string[],
    change: (store: (name: string) => IDBObjectStore) => void,
  ): Promise<void> {
    try {
      const transaction = await this.transaction(names, "readwrite");
      await new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
        change((name) => transaction.objectStore(name));
      });
    } catch (error) {
      if (!isFull(error)) throw new StorageError(error);
      throw new PageFullError();
    }
  }
}

const isRecent = ({ created }: SendingKey, now: number) => now - created < ABANDONED_AFTER;

/** Every key that starts with these values: arrays sort after numbers. */
function within(...start: (string | number)[]): IDBKeyRange {
  return IDBKeyRange.bound(start, [...start, []]);
}
