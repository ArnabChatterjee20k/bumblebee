import type { OutgoingFile } from "./direct";

export interface Selection {
  files: OutgoingFile[];
  emptyFolders: number;
}

/** A fixed order, so choosing the same files again is recognised. */
const sorted = (files: OutgoingFile[]) =>
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

export function filesFromInput(input: HTMLInputElement): OutgoingFile[] {
  const files = Array.from(input.files ?? [], (file) => ({
    path: file.webkitRelativePath || file.name,
    file,
  }));
  return sorted(files);
}

export const canChooseFolder = () => "webkitdirectory" in HTMLInputElement.prototype;

/** Reads dropped files and folders. Call it inside the drop event, before anything else waits. */
export async function filesFromDrop(items: DataTransferItemList): Promise<Selection> {
  const entries = Array.from(items, (item) => item.webkitGetAsEntry()).filter((e) => e !== null);
  const selection: Selection = { files: [], emptyFolders: 0 };
  for (const entry of entries) await collect(entry, selection);
  sorted(selection.files);
  return selection;
}

async function collect(entry: FileSystemEntry, into: Selection): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) =>
      (entry as FileSystemFileEntry).file(resolve, reject),
    );
    into.files.push({ path: entry.fullPath.replace(/^\//, ""), file });
    return;
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  let found = 0;
  while (true) {
    // Each call gives at most 100 entries; an empty answer means the end.
    const children = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject),
    );
    if (children.length === 0) break;
    found += children.length;
    for (const child of children) await collect(child, into);
  }
  if (found === 0) into.emptyFolders++;
}

/** The buttons give files or one folder. Anything else was dropped on the page. */
export function howChosen(files: { path: string }[]): "files" | "folder" | "mixed" {
  if (!files.some(({ path }) => path.includes("/"))) return "files";
  return new Set(files.map(({ path }) => path.split("/")[0])).size === 1 ? "folder" : "mixed";
}
