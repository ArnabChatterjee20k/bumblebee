import { CodeError, MAX_TEXT, readCode } from "./codes";

/** Where a tab leaves a second code for the tab that showed the first one. */
const KEY = "bumblebee.second-code";
/** Enough to go back to the other tab, which may only wake up then. */
const KEEP_MS = 2 * 60_000;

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
 * Passes a second code on to the tab that waits for it. It is stored, because phones stop tabs that
 * are out of sight, and those would miss a message.
 */
export function handOver(code: string, onTaken: () => void): () => void {
  let left: string | null = null;
  const listen = ({ key, oldValue, newValue }: StorageEvent) => {
    // Another tab also deletes an old one, without using it.
    if (key === KEY && newValue === null && oldValue === left && isRecent(oldValue)) onTaken();
  };
  addEventListener("storage", listen);
  left = leave(code);
  return () => removeEventListener("storage", listen);
}

/** Stores a code for a moment: every page on the same address could read it. */
export function leave(code: string): string | null {
  const left = `${Date.now()} ${code}`;
  const clear = () => {
    clearTimeout(timer);
    removeEventListener("pagehide", clear);
    if (read() === left) forget();
  };
  const timer = setTimeout(clear, KEEP_MS);
  addEventListener("pagehide", clear);
  try {
    localStorage.setItem(KEY, left);
  } catch {
    return null; // Then the person has to paste it.
  }
  dispatchEvent(new Event("storage")); // which the browser only sends to other tabs
  return left;
}

/** One that stayed because the browser ended the tab that left it. */
export function forgetOldCode(): void {
  const left = read();
  if (left !== null && !isRecent(left)) forget();
}

/** Calls back with codes from other tabs that this one is waiting for. */
export function awaitHandedOver(
  expects: (code: string) => boolean,
  onCode: (code: string) => void,
): () => void {
  const look = () => {
    forgetOldCode();
    const code = read()?.split(" ")[1];
    if (code === undefined || !expects(code)) return;
    forget();
    onCode(code);
  };
  addEventListener("storage", look);
  document.addEventListener("visibilitychange", look);
  look();
  return () => {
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
