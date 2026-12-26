import { formatSize } from "../format";
import { within } from "./within";

/** A full disk can keep the browser from answering. */
const ANSWER_TIME = 2000;
/** After an accept the other device hears it too, and need not know it to the byte. */
const TOLD_IN = 100_000;
const LOOK_EVERY = 500;
const WORTH_WAITING = 30_000;
const UNSEEN = 15_000;
/** The records about a deletion can take more than a small file did, and then the count never goes down. */
const TOO_LITTLE = 1_000_000;
const LOOK_FOR = 3 * 60_000;
/** Chrome tells a page at most this much, whatever the real limit is. */
const SAID_TO_ALL = 10 * 2 ** 30;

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

async function estimate(): Promise<Required<StorageEstimate> | null> {
  try {
    const { quota, usage } = await within(ANSWER_TIME, navigator.storage.estimate());
    return quota === undefined || usage === undefined ? null : { quota, usage };
  } catch {
    return null;
  }
}

/**
 * What the browser says that this page may still store. Null when it doesn't say, as on plain http
 * and mostly in Chrome. Then only trying shows it. A smaller number of Chrome is still more than fits:
 * version 153 says 3 GiB in a private window that takes 0.9 GB.
 */
export async function freeSpace(): Promise<number | null> {
  const said = await estimate();
  const free = said && Math.max(0, said.quota - said.usage);
  return free !== null && free < SAID_TO_ALL ? free : null;
}

/** How much this page takes, or null. Unlike the limit, Chrome tells this truly. */
export const usedSpace = async () => (await estimate())?.usage ?? null;

/** Whether deleted space can be used again. Unknown when the browser never showed it. */
export type DeletedSpace = "free" | "awaited" | "unknown";

/**
 * Space that was deleted and is not free yet. In a normal window, Chrome 159 waits until the page
 * has let go of every Blob that it read of it, and it does so when it likes: after 10 to 20 seconds
 * while it is busy, and later when nothing happens. So the wait makes something happen.
 */
export class SpaceToCome {
  private awaited: { below: number | null; since: number } | null = null;
  private wasSeenFree = true;
  private looking: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly onFree: () => void) {}

  get state(): DeletedSpace {
    if (this.awaited) return "awaited";
    return this.wasSeenFree ? "free" : "unknown";
  }

  /** Trying again makes sense, but not for ever. */
  get isWorthWaiting(): boolean {
    return this.awaited !== null && Date.now() - this.awaited.since < WORTH_WAITING;
  }

  deleted(bytes: number, usedBefore: number | null): void {
    if (bytes < TOO_LITTLE) return;
    const before = this.awaited && this.isWorthWaiting ? this.awaited.below : usedBefore;
    // The records of it take a little too, so it is never exact.
    const below = before === null ? null : before - bytes * 0.9;
    this.awaited = { below, since: Date.now() };
    clearTimeout(this.looking);
    this.look();
  }

  stored(bytes: number): void {
    if (this.awaited?.below) this.awaited.below += bytes;
  }

  private async look(): Promise<void> {
    const { awaited } = this;
    const used = await usedSpace();
    if (!awaited || this.awaited !== awaited) return;
    const { below, since } = awaited;
    const isCounted = used !== null && below !== null;
    const isFree = isCounted && used <= below;
    // Without a number there is nothing to see. With one, something else may have taken the space.
    const isOver = Date.now() - since > (isCounted ? LOOK_FOR : UNSEEN);
    if (isFree || isOver) {
      this.awaited = null;
      this.wasSeenFree = isFree;
      this.onFree();
    } else {
      if (this.isWorthWaiting) askToCleanUp();
      this.looking = setTimeout(() => this.look(), LOOK_EVERY);
    }
  }
}

/**
 * A page can't ask the browser to let go of what it no longer uses. But the browser does it when much
 * is taken and dropped again. Nothing is written into this, so it takes no real memory.
 */
function askToCleanUp(): void {
  try {
    Reflect.construct(ArrayBuffer, [32_000_000]); // the build leaves out a plain "new" that nobody uses
  } catch {} // there is little memory, so the browser cleans up anyway
}

const limitText = ({ needed, space }: TooLarge) =>
  `This needs ${formatSize(needed)}, but the browser lets this page store ${space > 0 ? `only ${formatSize(space)}` : "no more"}.`;

/** On the other device, which doesn't know why. */
export const hasSpaceFor = ({ needed, space }: TooLarge, who: string) =>
  space > 0
    ? `This needs ${formatSize(needed)}, but ${who} has space for only ${formatSize(space)}.`
    : `This needs ${formatSize(needed)}, but ${who} has no space left.`;
