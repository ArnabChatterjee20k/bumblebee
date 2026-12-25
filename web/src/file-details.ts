import type { FileMeta } from "./chunk";
import type { OutgoingFile } from "./direct";

/** What a device says when it doesn't know when a file was changed. */
const UNKNOWN = 0;
/** Between the two readings of the clock, in milliseconds, in case one of them is rounded. */
const ROUNDED = 2;

const known = new WeakMap<File, { size: number; modified: number }>();

/**
 * Read once for each file, because both can be another answer the next time, and the hash, the offer
 * and what is sent have to agree.
 */
export function detailsOf({ path, file }: OutgoingFile): FileMeta {
  let details = known.get(file);
  if (!details) {
    details = { size: file.size, modified: modifiedAt(file) };
    known.set(file, details);
  }
  return { path, ...details };
}

/**
 * Chrome says "now" for a file without a date. Then the same file would be another one each time it
 * is chosen, and nothing would go on from what has arrived.
 */
function modifiedAt(file: File): number {
  const before = Date.now();
  const modified = file.lastModified;
  const isNow = modified >= before - ROUNDED && modified <= Date.now() + ROUNDED;
  return isNow ? UNKNOWN : modified;
}
