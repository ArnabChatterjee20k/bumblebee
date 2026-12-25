/** Kept in the tab while the browser's own window for files is open. */
const KEY = "bumblebee.choosing";

export interface InterruptedChoice {
  folder: boolean;
  /** Devices that were connected by hand. Those connections end with the page. */
  names: string[];
}

/**
 * On a phone that is short of memory, the browser may throw the page away behind that window. Then
 * nothing below runs, so the note is still there when the page starts again.
 */
let interrupted = take();
let connected: string[] = [];

/** Null after a reload, a window that was closed, or the first visit. */
export const interruptedChoice = (): InterruptedChoice | null => interrupted;

export function forgetInterruptedChoice(): void {
  interrupted = null;
}

export function noteConnected(names: string[]): void {
  connected = names;
}

export function beginChoosing(folder: boolean): void {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ folder, names: connected }));
  } catch {
    // Then nobody hears of it.
  }
  addEventListener("pagehide", endChoosing); // a reload is no surprise
}

export function endChoosing(): void {
  removeEventListener("pagehide", endChoosing);
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    // Then nothing is stored either.
  }
}

function take(): InterruptedChoice | null {
  try {
    const left = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    return left && JSON.parse(left);
  } catch {
    return null;
  }
}
