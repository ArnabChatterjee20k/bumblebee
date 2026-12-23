import type { SavedFile } from "./store";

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

type SavedPlace = Omit<SavedFile, "file">;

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

  constructor(private readonly root: FileSystemDirectoryHandle) {}

  /**
   * Whether this very file is here, and nobody changed it. The time of the last change also tells
   * it from a file of the same name and size in another folder.
   */
  async has({ path, size, modified }: SavedPlace): Promise<boolean> {
    try {
      const names = path.split("/");
      let folder = this.root;
      for (const name of names.slice(0, -1)) folder = await folder.getDirectoryHandle(name);
      const handle = await folder.getFileHandle(names.at(-1) ?? "");
      const file = await handle.getFile();
      return file.size === size && file.lastModified === modified;
    } catch {
      return false;
    }
  }

  async save(path: string, content: Blob): Promise<SavedPlace> {
    const cleaned = cleanPath(path);
    const slash = cleaned.lastIndexOf("/");
    // One at a time, so two files cannot find the same name free.
    const created = this.last.then(async () => {
      const parent = await this.folder(cleaned.slice(0, Math.max(0, slash)));
      return { place: parent.place, ...(await this.createFile(parent.handle, cleaned)) };
    });
    this.last = created.catch(() => {});
    const { place, folder, file } = await created;
    try {
      const writable = await file.createWritable();
      await writable.write(content);
      await writable.close();
      const { size, lastModified } = await file.getFile();
      if (size !== content.size) throw new Error(`“${path}” could not be saved completely.`);
      return { path: place + file.name, size, modified: lastModified };
    } catch (error) {
      await folder.removeEntry(file.name).catch(() => {});
      throw error;
    }
  }

  private async createFile(folder: FileSystemDirectoryHandle, path: string) {
    while (true) {
      const free = this.names.take(path);
      let name = free.slice(free.lastIndexOf("/") + 1);
      let taken = await exists(folder, name);
      if (taken === "refused") {
        // Browsers refuse some endings, such as ".lnk".
        name = `${name}_`;
        taken = await exists(folder, name);
      }
      if (!taken) return { folder, file: await folder.getFileHandle(name, { create: true }) };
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

/** Hands the content to the browser's downloads. Call the result once it is surely copied. */
export function download(content: Blob, name: string): () => void {
  const url = URL.createObjectURL(content);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  return () => URL.revokeObjectURL(url);
}
