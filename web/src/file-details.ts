import type { FileMeta } from "./chunk";
import type { OutgoingFile } from "./direct";

const known = new WeakMap<File, { size: number; modified: number }>();

/**
 * Read once for each file, because the hash, the offer and what is sent have to agree. For a file
 * without a date Chrome says "now", which is another time at the next look. Chosen again, such a
 * file is a new one: nobody could tell whether its content is still the same.
 */
export function detailsOf({ path, file }: OutgoingFile): FileMeta {
  let details = known.get(file);
  if (!details) {
    details = { size: file.size, modified: file.lastModified };
    known.set(file, details);
  }
  return { path, ...details };
}
