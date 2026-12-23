import { createBLAKE3, type IHasher } from "hash-wasm";

/** The same numbers and bytes as crates/core/src/chunk.rs. */
export const CHUNK_SIZE = 8 * 1024 * 1024;
export const FRAME_HEADER = 44;

/** Hashing this much takes a few milliseconds on a phone. */
const HASH_STEP = 1024 * 1024;

export interface FileMeta {
  path: string;
  size: number;
  modified: number;
}

export interface FrameHeader {
  file: number;
  chunk: number;
  length: number;
  hash: Uint8Array;
}

export function chunkCount(size: number): number {
  return Math.ceil(size / CHUNK_SIZE);
}

/** Zero when the file has no such chunk. */
export function chunkLength(size: number, chunk: number): number {
  return Math.max(0, Math.min(CHUNK_SIZE, size - chunk * CHUNK_SIZE));
}

export async function encodeFrame(
  file: number,
  chunk: number,
  data: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  const frame = new Uint8Array(FRAME_HEADER + data.length);
  const view = new DataView(frame.buffer);
  view.setUint32(0, file, true);
  view.setUint32(4, chunk, true);
  view.setUint32(8, data.length, true);
  frame.set(await hash(data), 12);
  frame.set(data, FRAME_HEADER);
  return frame;
}

export function decodeHeader(bytes: Uint8Array): FrameHeader {
  const view = new DataView(bytes.buffer, bytes.byteOffset, FRAME_HEADER);
  return {
    file: view.getUint32(0, true),
    chunk: view.getUint32(4, true),
    length: view.getUint32(8, true),
    hash: bytes.slice(12, FRAME_HEADER),
  };
}

/** Names a set of files: the same files give the same hash.. */
export function fileListHash(files: FileMeta[]): Promise<string> {
  const text = files.map((f) => `${f.path.length}:${f.path}${f.size}:${f.modified}:`).join("");
  return hashText(text);
}

export async function hashText(text: string): Promise<string> {
  const bytes = await hash(new TextEncoder().encode(text));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

let smallHasher: Promise<IHasher> | undefined;
const idleHashers: IHasher[] = [];

/** BLAKE3. Long data is hashed in steps, so the page can draw in between. */
export async function hash(data: Uint8Array): Promise<Uint8Array> {
  if (data.length <= HASH_STEP) {
    smallHasher ??= createBLAKE3();
    const hasher = await smallHasher;
    return hasher.init().update(data).digest("binary");
  }
  const hasher = idleHashers.pop() ?? (await createBLAKE3());
  hasher.init();
  for (let at = 0; at < data.length; at += HASH_STEP) {
    if (at > 0) await nextTask();
    hasher.update(data.subarray(at, at + HASH_STEP));
  }
  const result = hasher.digest("binary");
  idleHashers.push(hasher);
  return result;
}

/** Unlike setTimeout, never slowed down in a background tab. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}
