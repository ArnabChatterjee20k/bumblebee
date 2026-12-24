import { CodeError, MAX_TEXT, readCode } from "./codes";

/** Where a tab leaves a second code for the tab that showed the first one. */
const KEY = "bumblebee.second-code";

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
 * Passes a second code on to the tab that waits for it. It is stored, because phones stop tabs that are out of
 * sight, and those would miss a message.
 */
export function handOver(code: string, onTaken: () => void): () => void {
  const listen = ({ key, newValue }: StorageEvent) => {
    if (key === KEY && newValue === null) onTaken();
  };
  addEventListener("storage", listen);
  leave(code);
  return () => removeEventListener("storage", listen);
}

export function leave(code: string): void {
  try {
    localStorage.setItem(KEY, code);
    dispatchEvent(new Event("storage")); // which the browser only sends to other tabs
  } catch {
    // Then the person has to paste it.
  }
}

/** Calls back with codes from other tabs that this one is waiting for. */
export function awaitHandedOver(
  expects: (code: string) => boolean,
  onCode: (code: string) => void,
): () => void {
  const look = () => {
    try {
      const code = localStorage.getItem(KEY);
      if (code === null || !expects(code)) return;
      localStorage.removeItem(KEY);
      onCode(code);
    } catch {
      // Without storage, the camera in the page and pasting still work.
    }
  };
  addEventListener("storage", look);
  document.addEventListener("visibilitychange", look);
  look();
  return () => {
    removeEventListener("storage", look);
    document.removeEventListener("visibilitychange", look);
  };
}
