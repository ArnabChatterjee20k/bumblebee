import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { zip } from "./zip";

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
    { path: "a/hello.txt", modified, content: new Blob(["hello ", "bee"]) },
    { path: "फ़ोटो 🐝.txt", modified: -1, content: new Blob([]) },
    { path: "big", modified, content: new Blob([big]) },
  ]);
  expect(await readBack(blob)).toEqual([
    ["a/hello.txt", 9, "hello bee", [2024, 5, 6, 7, 8, 10]],
    ["फ़ोटो 🐝.txt", 0, "", [1980, 1, 1, 0, 0, 0]],
    ["big", big.length, "A".repeat(20), [2024, 5, 6, 7, 8, 10]],
  ]);
});

test("more files than a plain zip can count", async () => {
  const content = new Blob([]);
  const entries = Array.from({ length: 65_536 }, (_, i) => ({ path: `${i}`, modified, content }));
  expect(await readBack(await zip(entries))).toHaveLength(65_536);
});
