import { blake3 } from "hash-wasm";
import { expect, test } from "vitest";
import {
  CHUNK_SIZE,
  chunkCount,
  chunkLength,
  decodeHeader,
  encodeFrame,
  FRAME_HEADER,
  fileListHash,
  hash,
} from "./chunk";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

test("splits sizes into chunks", () => {
  expect(chunkCount(0)).toBe(0);
  expect(chunkCount(1)).toBe(1);
  expect(chunkCount(CHUNK_SIZE)).toBe(1);
  expect(chunkCount(CHUNK_SIZE + 1)).toBe(2);
  expect(chunkLength(CHUNK_SIZE + 1, 0)).toBe(CHUNK_SIZE);
  expect(chunkLength(CHUNK_SIZE + 1, 1)).toBe(1);
  expect(chunkLength(CHUNK_SIZE, 1)).toBe(0);
  expect(chunkLength(0, 0)).toBe(0);
});

// The same bytes are asserted in crates/core/src/chunk.rs.
test("the frame layout is stable", async () => {
  const bee = new TextEncoder().encode("bee");
  const frame = await encodeFrame(1, 258, bee);
  expect([...frame.subarray(0, 12)]).toEqual([1, 0, 0, 0, 2, 1, 0, 0, 3, 0, 0, 0]);
  expect(hex(frame.subarray(12, 44))).toBe(await blake3(bee));
  expect([...frame.subarray(FRAME_HEADER)]).toEqual([...bee]);
  const header = decodeHeader(frame);
  expect(header).toMatchObject({ file: 1, chunk: 258, length: 3 });
  expect(hex(header.hash)).toBe(await blake3(bee));
});

test("hashes long data in steps, several at once", async () => {
  const inputs = [3_000_001, 1_048_576, 0].map((size, i) => new Uint8Array(size).fill(i + 1));
  const hashes = await Promise.all(inputs.map(hash));
  expect(hashes.map(hex)).toEqual(await Promise.all(inputs.map((input) => blake3(input))));
});

test("the hash of a file list changes with every field", async () => {
  const file = { path: "a/b.txt", size: 12, modified: 34 };
  const hashes = await Promise.all(
    [
      [file],
      [{ ...file, path: "a/b.tx" }],
      [{ ...file, size: 1, modified: 234 }],
      [{ ...file, size: 123, modified: 4 }],
      [file, file],
    ].map(fileListHash),
  );
  expect(new Set(hashes).size).toBe(hashes.length);
  expect(await fileListHash([{ ...file }])).toBe(hashes[0]);
});
