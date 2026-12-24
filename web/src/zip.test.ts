import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { endRecords, zip } from "./zip";

const modified = new Date(2024, 4, 6, 7, 8, 10).getTime();

/** What Python's zipfile reads, after checking every CRC. */
async function readBack(blob: Blob): Promise<[string, number, string, number[]][]> {
  const folder = mkdtempSync(join(tmpdir(), "zip-"));
  const path = join(folder, "test.zip");
  writeFileSync(path, Buffer.from(await blob.arrayBuffer()));
  const script = `
import json, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
assert z.testzip() is None
print(json.dumps([[i.filename, i.file_size, z.read(i)[:20].decode(), i.date_time] for i in z.infolist()]))`;
  try {
    const output = execFileSync("python3", ["-I", "-c", script, path], { maxBuffer: 1e9 });
    return JSON.parse(output.toString());
  } finally {
    rmSync(folder, { recursive: true });
  }
}

test("Python reads the zip", async () => {
  const big = new Uint8Array(9 * 1024 * 1024).fill(65);
  const blob = await zip([
    { path: "a/hello.txt", modified, pieces: [new Blob(["hello "]), new Blob(["bee"])] },
    { path: "फ़ोटो 🐝.txt", modified: -1, pieces: [] },
    { path: "big", modified, pieces: [new Blob([big])] },
  ]);
  expect(await readBack(blob)).toEqual([
    ["a/hello.txt", 9, "hello bee", [2024, 5, 6, 7, 8, 10]],
    ["फ़ोटो 🐝.txt", 0, "", [1980, 1, 1, 0, 0, 0]],
    ["big", big.length, "A".repeat(20), [2024, 5, 6, 7, 8, 10]],
  ]);
});

test("the end records grow only when a plain zip cannot count that far", () => {
  const plain = endRecords(65_534, 100, 200);
  expect(plain).toHaveLength(22);
  const manyFiles = new DataView(endRecords(65_535, 100, 200).buffer);
  expect(manyFiles.byteLength).toBe(56 + 20 + 22);
  expect(manyFiles.getBigUint64(32, true)).toBe(65_535n);
  expect(manyFiles.getUint16(76 + 10, true)).toBe(0xffff);
  const bigFiles = new DataView(endRecords(1, 100, 5 * 2 ** 32 + 7).buffer);
  expect(bigFiles.getBigUint64(48, true)).toBe(5n * 2n ** 32n + 7n); // where the directory is
  expect(bigFiles.getBigUint64(56 + 8, true)).toBe(5n * 2n ** 32n + 107n); // where this record is
  expect(bigFiles.getUint32(76 + 16, true)).toBe(0xffffffff);
});
