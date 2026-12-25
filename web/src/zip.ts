import { createCRC32 } from "hash-wasm";

export interface ZipEntry {
  path: string;
  /** Milliseconds since 1970. */
  modified: number;
  /** In order. Each is read as a whole, so none may be big. */
  pieces: Blob[];
}

const MAX_U16 = 0xffff;
const MAX_U32 = 0xffffffff;

/** An uncompressed zip that refers to the entries, so big files never sit in memory. */
export async function zip(entries: ZipEntry[]): Promise<Blob> {
  const crc = await createCRC32();
  const parts: BlobPart[] = [];
  const directory: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;

  for (const { path, modified, pieces } of entries) {
    crc.init();
    for (const piece of pieces) crc.update(new Uint8Array(await piece.arrayBuffer()));
    const name = new TextEncoder().encode(path);
    const checksum = Number.parseInt(crc.digest(), 16);
    const size = sizeOf(pieces);
    const bigSize = size >= MAX_U32;
    const bigOffset = offset >= MAX_U32;

    const shared = (version: number, extraLength: number) => [
      u16(version),
      u16(0x0800), // names are UTF-8
      u16(0), // stored
      ...dosTime(modified),
      u32(checksum),
      u32(bigSize ? MAX_U32 : size),
      u32(bigSize ? MAX_U32 : size),
      u16(name.length),
      u16(extraLength),
    ];
    const zip64 = (values: number[]) =>
      values.length === 0 ? [] : [u16(1), u16(values.length * 8), ...values.map(u64)];
    const sizes = bigSize ? [size, size] : [];

    const localExtra = join(zip64(sizes));
    const local = join([
      u32(0x04034b50),
      ...shared(bigSize ? 45 : 20, localExtra.length),
      name,
      localExtra,
    ]);
    const extra = join(zip64(bigOffset ? [...sizes, offset] : sizes));
    directory.push(
      join([
        u32(0x02014b50),
        u16((3 << 8) | 45), // made on Unix, so the permissions below count
        ...shared(bigSize || bigOffset ? 45 : 20, extra.length),
        u16(0), // comment
        u16(0), // disk
        u16(0), // internal attributes
        u32(0o100644 * 0x10000),
        u32(bigOffset ? MAX_U32 : offset),
        name,
        extra,
      ]),
    );
    parts.push(local, ...pieces);
    offset += local.length + size;
  }

  const directorySize = directory.reduce((sum, record) => sum + record.length, 0);
  const end = endRecords(entries.length, directorySize, offset);
  return new Blob([...parts, ...directory, end], { type: "application/zip" });
}

export const sizeOf = (pieces: { size: number }[]) =>
  pieces.reduce((sum, { size }) => sum + size, 0);

/** Says where the directory is. The longer zip64 form only when the numbers need it. */
export function endRecords(
  count: number,
  directorySize: number,
  offset: number,
): Uint8Array<ArrayBuffer> {
  const end: Uint8Array[] = [];
  if (count >= MAX_U16 || offset >= MAX_U32 || directorySize >= MAX_U32) {
    end.push(
      u32(0x06064b50),
      u64(44), // what follows of this record
      u16(45),
      u16(45),
      u32(0),
      u32(0),
      u64(count),
      u64(count),
      u64(directorySize),
      u64(offset),
      u32(0x07064b50), // where that record is
      u32(0),
      u64(offset + directorySize),
      u32(1),
    );
  }
  end.push(
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(Math.min(count, MAX_U16)),
    u16(Math.min(count, MAX_U16)),
    u32(Math.min(directorySize, MAX_U32)),
    u32(Math.min(offset, MAX_U32)),
    u16(0),
  );
  return join(end);
}

function u16(value: number): Uint8Array {
  return new Uint8Array([value, value >>> 8]);
}

function u32(value: number): Uint8Array {
  return new Uint8Array([value, value >>> 8, value >>> 16, value >>> 24]);
}

function u64(value: number): Uint8Array {
  return join([u32(value % 2 ** 32), u32(Math.floor(value / 2 ** 32))]);
}

/** Local time, in two-second steps from 1980 to 2107. */
function dosTime(milliseconds: number): Uint8Array[] {
  const date = new Date(milliseconds);
  const year = date.getFullYear();
  if (!(year >= 1980 && year <= 2107)) return [u16(0), u16((1 << 5) | 1)];
  return [
    u16((date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1)),
    u16(((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()),
  ];
}

function join(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
}
