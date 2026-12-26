import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

export const MIB = 1024 * 1024;
/** How the app cuts files; the sizes around it are where mistakes hide. */
export const CHUNK = 8 * MIB;

/** What is in each file, by path. */
export type Contents = Record<string, string>;

export async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

/** Every file below `folder` except what bumblebee keeps for itself. */
export async function contentsOf(folder: string): Promise<Contents> {
  const contents: Contents = {};
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const name = relative(folder, path).split(sep).join("/");
    if (!name.startsWith(".bumblebee/")) contents[name] = await hashFile(path);
  }
  return contents;
}

/**
 * For a poll that lists a folder: a browser renames its temporary file when that is whole, which can
 * be between the listing and the reading. Then the poll looks again. Everything else still fails.
 */
export function whileRenamed(error: unknown): Contents {
  const { code, message } = error as NodeJS.ErrnoException;
  if (code === "ENOENT" || message.startsWith("page.evaluate: NotFoundError:")) return {};
  throw error;
}

/** The same contents one folder further down. */
export const inFolder = (folder: string, contents: Contents): Contents =>
  Object.fromEntries(Object.entries(contents).map(([path, hash]) => [`${folder}/${path}`, hash]));

/** Writes files with random contents, so that a mix-up can't go unnoticed. Gives their paths. */
export async function makeFiles(folder: string, sizes: Record<string, number>): Promise<string[]> {
  const paths: string[] = [];
  for (const [name, size] of Object.entries(sizes)) {
    const path = join(folder, name);
    await mkdir(dirname(path), { recursive: true });
    if (size <= CHUNK) await writeFile(path, randomBytes(size));
    else await writeLarge(path, size);
    paths.push(path);
  }
  return paths;
}

export async function makeFile(folder: string, name: string, size: number): Promise<string> {
  await makeFiles(folder, { [name]: size });
  return join(folder, name);
}

async function writeLarge(path: string, size: number): Promise<void> {
  const file = await open(path, "w");
  try {
    for (let left = size; left > 0; left -= CHUNK) {
      await file.write(randomBytes(Math.min(left, CHUNK)));
    }
  } finally {
    await file.close();
  }
}

const run = promisify(execFile);

/** Unpacks with a program that is not ours, which also checks the zip's checksums. */
export async function unzip(zip: string, scratch: string): Promise<Contents> {
  const folder = await mkdtemp(join(scratch, "unzipped-"));
  await run("python3", ["-I", "-m", "zipfile", "-e", zip, folder]);
  return contentsOf(folder);
}
