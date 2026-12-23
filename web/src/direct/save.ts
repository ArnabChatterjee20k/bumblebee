import type { Store } from "./store";

/** Leaves room for a " (123)" under the 255-byte limit most file systems have. */
const MAX_COMPONENT = 240;
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[1-9¹²³])\s*(\.|$)/i;

/** A name every operating system accepts. The path is known to have no empty, "." or ".." part. */
export function cleanPath(path: string): string {
  return path.split("/").map(cleanComponent).join("/");
}

function cleanComponent(part: string): string {
  const cleaned = part
    .toWellFormed()
    .replace(/[\p{Cc}\\<>:"|?*]/gu, "_")
    .replace(/[. ]+$/, (end) => "_".repeat(end.length));
  return shorten(RESERVED.test(cleaned) ? `_${cleaned}` : cleaned);
}

function shorten(name: string): string {
  const length = (text: string) => new TextEncoder().encode(text).length;
  if (length(name) <= MAX_COMPONENT) return name;
  const [stem, extension] = splitExtension(name);
  const end = length(extension) > 32 ? "" : extension;
  let room = MAX_COMPONENT - length(end);
  let kept = "";
  for (const character of stem) {
    room -= length(character);
    if (room < 0) break;
    kept += character;
  }
  return kept + end;
}

/** Splits "a.tar.gz" into "a.tar" and ".gz". A leading dot is part of the name. */
function splitExtension(path: string): [string, string] {
  const dot = path.lastIndexOf(".");
  return dot > path.lastIndexOf("/") + 1 ? [path.slice(0, dot), path.slice(dot)] : [path, ""];
}

/** Turns "a.txt" into "a.txt", then "a (1).txt", "a (2).txt", … */
export class FreeNames {
  private readonly next = new Map<string, number>();

  take(path: string): string {
    const key = path.toLowerCase();
    const count = this.next.get(key) ?? 0;
    this.next.set(key, count + 1);
    if (count === 0) return path;
    const [stem, extension] = splitExtension(path);
    // The new name could be the wish of another file.
    return this.take(`${stem} (${count})${extension}`);
  }
}

interface SavedFolder {
  handle: FileSystemDirectoryHandle;
  place: string;
}

/** Saves files into a folder the user chose, under names that were free. */
export class FolderSaver {
  private readonly names = new FreeNames();
  /** By the wished path. The place is the real one, with a slash at the end. */
  private readonly folders = new Map<string, SavedFolder>();
  private last: Promise<unknown> = Promise.resolve();

  constructor(readonly root: FileSystemDirectoryHandle) {}

  /** Whether a file that was saved here earlier is still here, and whole. */
  async has(place: string, size: number): Promise<boolean> {
    try {
      const { folder, name } = await this.find(place);
      const handle = await folder.getFileHandle(name);
      return (await handle.getFile()).size === size;
    } catch {
      return false;
    }
  }

  /** Deletes what a page that was closed left behind. False when that is not possible now. */
  async removeEmpty(place: string): Promise<boolean> {
    try {
      const { folder, name } = await this.find(place);
      const { size } = await (await folder.getFileHandle(name)).getFile();
      if (size === 0) await folder.removeEntry(name);
      return true;
    } catch (error) {
      return error instanceof DOMException && error.name === "NotFoundError";
    }
  }

  /**
   * Calls `onName` with the place before there is a file, and returns it when the file is whole.
   * The browser shows an empty file in between.
   */
  async save(
    path: string,
    content: Blob,
    onName: (place: string) => Promise<void>,
  ): Promise<string> {
    const cleaned = cleanPath(path);
    const slash = cleaned.lastIndexOf("/");
    // One at a time, so two files cannot find the same name free.
    const created = this.last.then(async () => {
      const parent = await this.folder(cleaned.slice(0, Math.max(0, slash)));
      const name = await this.freeName(parent.handle, cleaned);
      const place = parent.place + name;
      await onName(place);
      const file = await parent.handle.getFileHandle(name, { create: true });
      return { folder: parent.handle, place, file };
    });
    this.last = created.catch(() => {});
    const { place, folder, file } = await created;
    let writable: FileSystemWritableFileStream | undefined;
    try {
      writable = await file.createWritable();
      await writable.write(content);
      await writable.close();
      const { size } = await file.getFile();
      if (size !== content.size) throw new Error(`“${path}” could not be saved completely.`);
      return place;
    } catch (error) {
      await writable?.abort().catch(() => {}); // or the browser keeps the file locked
      await folder.removeEntry(file.name).catch(() => {});
      throw error;
    }
  }

  private async find(place: string) {
    const names = place.split("/");
    const name = names.pop() ?? "";
    let folder = this.root;
    for (const part of names) folder = await folder.getDirectoryHandle(part);
    return { folder, name };
  }

  private async freeName(folder: FileSystemDirectoryHandle, path: string): Promise<string> {
    while (true) {
      const free = this.names.take(path);
      let name = free.slice(free.lastIndexOf("/") + 1);
      let taken = await exists(folder, name);
      if (taken === "refused") {
        // Browsers refuse some endings, such as ".lnk".
        name = `${name}_`;
        taken = await exists(folder, name);
      }
      if (!taken) return name;
    }
  }

  private async folder(path: string): Promise<SavedFolder> {
    if (path === "") return { handle: this.root, place: "" };
    const known = this.folders.get(path);
    if (known) return known;
    const slash = path.lastIndexOf("/");
    const parent = await this.folder(path.slice(0, Math.max(0, slash)));
    const name = path.slice(slash + 1);
    for (let count = 0; ; count++) {
      try {
        const wanted = count === 0 ? name : `${name} (${count})`;
        const handle = await parent.handle.getDirectoryHandle(wanted, { create: true });
        const folder = { handle, place: `${parent.place}${wanted}/` };
        this.folders.set(path, folder);
        return folder;
      } catch (error) {
        // A file already has this name.
        if (!(error instanceof DOMException && error.name === "TypeMismatchError")) throw error;
      }
    }
  }
}

async function exists(
  folder: FileSystemDirectoryHandle,
  name: string,
): Promise<boolean | "refused"> {
  try {
    await folder.getFileHandle(name);
    return true;
  } catch (error) {
    if (error instanceof TypeError) return "refused";
    const kind = error instanceof DOMException ? error.name : "";
    if (kind === "NotFoundError") return false;
    if (kind === "TypeMismatchError") return true;
    throw error;
  }
}

/** Every page that can choose a folder has locks. They end when the page is closed. */
const lockOf = (transfer: string) => `bumblebee-saving-${transfer}`;

/** Keeps other tabs from taking the file for one that nobody finishes. */
export function whileSaving(transfer: string, save: () => Promise<void>): Promise<void> {
  if (!navigator.locks) return save();
  return navigator.locks.request(lockOf(transfer), { mode: "shared" }, save);
}

/**
 * Deletes empty files that a page left in the folder when it was closed while saving. Does nothing
 * while any page still saves this transfer, because its file could be finished in this moment.
 */
export async function removeUnfinished(
  store: Store,
  id: string,
  folder: FileSystemDirectoryHandle,
): Promise<void> {
  await navigator.locks?.request(lockOf(id), { ifAvailable: true }, async (lock) => {
    if (!lock) return;
    const saver = new FolderSaver(folder);
    for (const { file, path } of await store.unfinished(id)) {
      if (await saver.removeEmpty(path)) await store.forgetPlace(id, file);
    }
  });
}

/** Hands the content to the browser's downloads. Call the result once it is surely copied. */
export function download(content: Blob, name: string): () => void {
  const url = URL.createObjectURL(content);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  return () => URL.revokeObjectURL(url);
}
