import { CodeError, MAX_TEXT, readCode } from "./codes";

/** Where a tab leaves a code for another tab that it belongs to. */
const KEY = "bumblebee.code";
/** Enough to go back to the other tab, which may only wake up then. */
const KEEP_MS = 2 * 60_000;
const LOOK_EVERY_MS = 1000;

export const codeLink = (code: string) => `${location.origin}${import.meta.env.BASE_URL}#c=${code}`;

/** From a whole link, or only the code. Anything else is left for `readCode` to refuse. */
export function codeIn(text: string): string {
  // Longer texts are never looked through.
  const short = text.trim().slice(0, 2 * MAX_TEXT);
  return /#c=(.*)$/.exec(short)?.[1] ?? short;
}

/** Takes the code out of the address: it works once, and would be left in the history. */
export function takeCode(): string | null {
  if (!location.hash.startsWith("#c=")) return null;
  const code = codeIn(location.hash);
  history.replaceState(null, "", location.pathname);
  return code;
}

export const isAnswer = (code: string): boolean => {
  try {
    return readCode(code).kind === "answer";
  } catch (error) {
    if (error instanceof CodeError) return false;
    throw error;
  }
};

/**
 * Passes a code on: a second one to the tab that shows the first, or a first one to a tab with a
 * transfer. It is stored, because phones stop tabs that are out of sight, and those would miss a
 * message.
 */
export function handOver(code: string, onTaken: () => void): () => void {
  let left: string | null = null;
  const listen = ({ key, oldValue, newValue }: StorageEvent) => {
    // Another tab also deletes an old one, without using it.
    if (key === KEY && newValue === null && oldValue === left && isRecent(oldValue)) onTaken();
  };
  addEventListener("storage", listen);
  const { text, clear } = leave(code);
  left = text;
  return () => {
    removeEventListener("storage", listen);
    clear();
  };
}

/** Stores a code for a moment: every page on the same address could read it. */
export function leave(code: string): { text: string; clear: () => void } {
  const text = `${Date.now()} ${code}`;
  const clear = () => {
    clearTimeout(timer);
    removeEventListener("pagehide", clear);
    if (read() === text) forget();
  };
  const timer = setTimeout(clear, KEEP_MS);
  addEventListener("pagehide", clear);
  try {
    localStorage.setItem(KEY, text);
    dispatchEvent(new Event("storage")); // which the browser only sends to other tabs
  } catch {
    // Then the person has to paste it.
  }
  return { text, clear };
}

/** One that stayed because the browser ended the tab that left it. */
export function forgetOldCode(): void {
  const left = read();
  if (left !== null && !isRecent(left)) forget();
}

/** Calls back with a second code from another tab that this one is waiting for. */
export function awaitHandedOver(
  expects: (code: string) => boolean,
  onCode: (code: string) => void,
): () => void {
  return keepLooking(() => {
    forgetOldCode();
    const code = read()?.split(" ")[1];
    if (code === undefined || !expects(code)) return;
    forget();
    onCode(code);
  });
}

/** Which first code was used, by the time when it was left. */
const USED = "bumblebee.code-used";
/** The person has seen the question for it. */
let asked: string | undefined;

/**
 * Calls back with first codes that another tab left. Every tab with a transfer gets them, because
 * only the person knows which one is meant. `left` is what `claimFirstCode` wants to know.
 */
export function awaitFirstCode(onCode: (code: string, left: string) => void): () => void {
  return keepLooking(() => {
    forgetOldCode();
    const [left, code] = read()?.split(" ") ?? [];
    if (!left || !code || left === asked || isAnswer(code)) return;
    asked = left;
    onCode(code, left);
  });
}

/** Tells all tabs that this one connects with the code. Without `left`, with the newest one. */
export function claimFirstCode(left = read()?.split(" ")[0]): void {
  if (!left) return;
  try {
    localStorage.setItem(USED, left);
  } catch {
    return; // then no other tab has it either
  }
  if (read()?.startsWith(`${left} `)) forget();
}

export function awaitFirstCodeUsed(left: string, onUsed: () => void): () => void {
  return keepLooking(() => {
    if (localStorage.getItem(USED) === left) onUsed();
  });
}

function keepLooking(look: () => void): () => void {
  addEventListener("storage", look);
  document.addEventListener("visibilitychange", look);
  // It may miss the change, or hear of it before it can read the new value.
  const timer = setInterval(look, LOOK_EVERY_MS);
  look();
  return () => {
    clearInterval(timer);
    removeEventListener("storage", look);
    document.removeEventListener("visibilitychange", look);
  };
}

function isRecent(left: string | null): boolean {
  const age = Date.now() - Number(left?.split(" ")[0]);
  return age >= 0 && age < KEEP_MS;
}

/** Without storage, the camera in the page and pasting still work. */
function read(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function forget(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // Then nothing is stored either.
  }
}

/** Held by every tab with a transfer. The browser lets go of it when the tab is gone. */
const WORKING = "bumblebee.transfer";

/** Tells other tabs that this one has a transfer, until it is called back. */
export function holdTransfer(): () => void {
  let release = () => {};
  const done = new Promise<void>((resolve) => {
    release = resolve;
  });
  // Old browsers don't have it. There, a new tab connects by itself.
  navigator.locks?.request(WORKING, { mode: "shared" }, () => done).catch(() => {});
  return release;
}

/** When a transfer was last connected, for new tabs. A tab that the phone stopped can't let go itself. */
const CONNECTED = "bumblebee.connected";
/** After that nobody goes on with it, and codes for new files must not end up at it. */
const LEFT_AFTER = 5 * 60_000;

export function noteTransfer(): void {
  try {
    localStorage.setItem(CONNECTED, String(Date.now()));
  } catch {
    // Then new tabs connect by themselves.
  }
}

function wasConnectedLately(): boolean {
  try {
    const age = Date.now() - Number(localStorage.getItem(CONNECTED));
    return age >= 0 && age < LEFT_AFTER;
  } catch {
    return false;
  }
}

export async function isTransferElsewhere(): Promise<boolean> {
  if (!wasConnectedLately()) return false;
  const locks = await navigator.locks?.query().catch(() => null);
  return locks?.held?.some(({ name }) => name === WORKING) ?? false;
}
