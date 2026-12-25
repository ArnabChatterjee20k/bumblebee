import { formatSize } from "../format";
import { within } from "./within";

/** A full disk can keep the browser from answering. */
const ANSWER_TIME = 2000;
/** The other device hears it too, and need not know it to the byte. */
const TOLD_IN = 100_000;

/** How much something needs, and how much of it the browser can keep for this page. */
export interface TooLarge {
  needed: number;
  space: number;
}

/**
 * The browser stores no more for this page. That is a limit of its own, small in a private window.
 * A disk that is full is a `StorageError`, or an error of the folder that was chosen.
 */
export class PageFullError extends Error {
  override name = "QuotaExceededError";
  readonly tooLarge: TooLarge | undefined;

  constructor(exact?: TooLarge) {
    const tooLarge = exact && { ...exact, space: exact.space - (exact.space % TOLD_IN) };
    super(
      `${tooLarge ? limitText(tooLarge) : "The browser stores no more for this page."} Private windows get little, so try a normal one. Or free some space on this device, or let them send fewer files at once.`,
    );
    this.tooLarge = tooLarge;
  }
}

/**
 * What the browser says that this page may still store. Null when it doesn't say, as on plain http.
 * It can be less: Chrome 159 says 10 GB in a private window that takes 1.6 GB.
 */
export async function freeSpace(): Promise<number | null> {
  try {
    const { quota, usage } = await within(ANSWER_TIME, navigator.storage.estimate());
    return quota === undefined || usage === undefined ? null : Math.max(0, quota - usage);
  } catch {
    return null;
  }
}

const limitText = ({ needed, space }: TooLarge) =>
  `This needs ${formatSize(needed)}, but the browser lets this page store ${space > 0 ? `only ${formatSize(space)}` : "no more"}.`;

/** On the other device, which doesn't know why. */
export const hasSpaceFor = ({ needed, space }: TooLarge, who: string) =>
  space > 0
    ? `This needs ${formatSize(needed)}, but ${who} has space for only ${formatSize(space)}.`
    : `This needs ${formatSize(needed)}, but ${who} has no space left.`;
