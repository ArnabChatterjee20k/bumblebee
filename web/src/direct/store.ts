import type { Chunk } from "./chunk-receiver";
import type { ReconnectKey } from "./messages";

const DAY = 24 * 60 * 60 * 1000;
const ABANDONED_AFTER = 7 * DAY;
/** The browser may still be copying a download out of our storage. */
const DOWNLOADED_AFTER = DAY / 24;
const UNUSED_ROOM_AFTER = DAY;

export interface Room {
  room: string;
  created: number;
  /** Someone else has been in it. */
  used: boolean;
}

export interface TransferRecord {
  id: string;
  reconnect: ReconnectKey;
  updated: number;
  downloaded: boolean;
  /**
   * The try that works on it, on any tab. Only this one may delete stored chunks, or it would take
   * them away from a newer try that counts on them.
   */
  owner: string;
  /** The folder that files were last saved in. */
  folder?: FileSystemDirectoryHandle;
}

/** Where a file is in the chosen folder. */
interface Place {
  file: number;
  path: string;
  /** Its name was taken, but it is not written yet. */
  unfinished?: boolean;
}

/** What has arrived: whole files with their place in the folder, and chunks by file. */
export interface Arrived {
  saved: Map<number, string>;
  chunks: Map<number, Set<number>>;
}

/**
 * What direct mode remembers in IndexedDB. A chunk's presence is the record that it arrived, so
 * data and progress cannot disagree.
 */
export class Store {
  private database: Promise<IDBDatabase> | null = null;

  constructor(private readonly name = "bumblebee-direct") {}

  async setting(key: string): Promise<string | null> {
    return (await this.read<string | undefined>("settings", (s) => s.get(key))) ?? null;
  }

  setSetting(key: string, value: string | null): Promise<void> {
    return this.write(["settings"], (store) => {
      if (value === null) store("settings").delete(key);
      else store("settings").put(value, key);
    });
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

  /**
   * Makes `record.owner` the try that works on it. What the earlier one saved in a folder only
   * counts when `sameFolderAs` is still the record that is there.
   */
  takeOver(record: TransferRecord, sameFolderAs: TransferRecord | null): Promise<void> {
    return this.write(["transfers", "saved"], (store) => {
      const request: IDBRequest<TransferRecord | undefined> = store("transfers").get(record.id);
      request.onsuccess = () => {
        if (request.result?.owner !== sameFolderAs?.owner) {
          store("saved").delete(within(record.id));
        }
        store("transfers").put(record);
      };
    });
  }

  async arrived(id: string): Promise<Arrived> {
    const places = await this.places(id);
    const keys = await this.read("chunks", (s) => s.getAllKeys(within(id)));
    const chunks = new Map<number, Set<number>>();
    for (const [, file, chunk] of keys as [string, number, number][]) {
      const known = chunks.get(file);
      if (known) known.add(chunk);
      else chunks.set(file, new Set([chunk]));
    }
    // An earlier version stored only `true`. Without a place those files are fetched again.
    const finished = places.filter(({ path, unfinished }) => path && !unfinished);
    const saved = new Map(finished.map(({ file, path }) => [file, path]));
    return { saved, chunks };
  }

  putChunks(id: string, chunks: Chunk[]): Promise<void> {
    return this.write(["chunks"], (store) => {
      for (const { file, chunk, data } of chunks) {
        store("chunks").put(new Blob([data]), [id, file, chunk]);
      }
    });
  }

  /** Refers to the stored chunks without loading them. */
  async file(id: string, file: number): Promise<Blob> {
    return new Blob(await this.read<Blob[]>("chunks", (s) => s.getAll(within(id, file))));
  }

  /** Files whose name was taken in the folder, but which nobody finished. */
  async unfinished(id: string): Promise<Place[]> {
    return (await this.places(id)).filter(({ unfinished }) => unfinished);
  }

  markUnfinished(id: string, file: number, path: string, owner: string): Promise<void> {
    return this.writeAsOwner(id, owner, (store) => {
      store("saved").put({ file, path, unfinished: true }, [id, file]);
    });
  }

  forgetPlace(id: string, file: number): Promise<void> {
    return this.write(["saved"], (store) => store("saved").delete([id, file]));
  }

  /** The file is safe in the chosen folder, so its chunks can go. */
  markSaved(id: string, file: number, path: string, owner: string): Promise<void> {
    return this.writeAsOwner(id, owner, (store) => {
      store("saved").put({ file, path }, [id, file]);
      store("chunks").delete(within(id, file));
    });
  }

  markDownloaded(id: string, owner: string): Promise<void> {
    return this.writeAsOwner(id, owner, (store, record) =>
      store("transfers").put({ ...record, updated: Date.now(), downloaded: true }),
    );
  }

  forget(id: string, owner: string): Promise<void> {
    return this.writeAsOwner(id, owner, (store) => {
      store("transfers").delete(id);
      store("saved").delete(within(id));
      store("chunks").delete(within(id));
    });
  }

  async cleanUp(now = Date.now()): Promise<void> {
    for (const { id, updated, downloaded, owner } of await this.transfers()) {
      if (now - updated > (downloaded ? DOWNLOADED_AFTER : ABANDONED_AFTER))
        await this.forget(id, owner);
    }
    const unused = (await this.rooms()).filter(
      (r) => !r.used && now - r.created > UNUSED_ROOM_AFTER,
    );
    await this.deleteRooms(unused.map((r) => r.room));
  }

  private places(id: string): Promise<Place[]> {
    return this.read("saved", (s) => s.getAll(within(id)));
  }

  private open(): Promise<IDBDatabase> {
    this.database ??= new Promise((resolve, reject) => {
      const request = indexedDB.open(this.name, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        database.createObjectStore("settings");
        database.createObjectStore("rooms", { keyPath: "room" });
        database.createObjectStore("transfers", { keyPath: "id" });
        database.createObjectStore("saved"); // [transfer, file]
        database.createObjectStore("chunks"); // [transfer, file, chunk]
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return this.database;
  }

  private async read<T>(name: string, ask: (store: IDBObjectStore) => IDBRequest): Promise<T> {
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const request = ask(database.transaction(name).objectStore(name));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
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
    const database = await this.open();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(names, "readwrite");
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      change((name) => transaction.objectStore(name));
    });
  }
}

/** Every key that starts with these values: arrays sort after numbers. */
function within(...start: (string | number)[]): IDBKeyRange {
  return IDBKeyRange.bound(start, [...start, []]);
}
