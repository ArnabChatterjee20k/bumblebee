import { isTransferElsewhere } from "./code-link";

/** By secret, when this browser got it. */
const KEY = "bumblebee.secrets";
/** The pages that gave them have rarely been open for longer. */
const KEEP_MS = 24 * 60 * 60_000;

/**
 * What other tabs of this browser have, newest first. A camera app opens each code in a new tab, and
 * the device is still the same. But while another tab has a transfer, that one keeps its place.
 */
export async function secretsOfBrowser(): Promise<string[]> {
  return (await isTransferElsewhere()) ? [] : read().map(([secret]) => secret);
}

export function shareSecret(secret: string, max: number): void {
  const others = read().filter(([other]) => other !== secret);
  const newest = [[secret, Date.now()], ...others].slice(0, max);
  try {
    localStorage.setItem(KEY, JSON.stringify(newest));
  } catch {
    // Then a new tab is a new device.
  }
}

/** When the page starts. Until then old ones are only ignored. */
export function forgetOldSecrets(): void {
  const recent = read();
  try {
    if (recent.length > 0) localStorage.setItem(KEY, JSON.stringify(recent));
    else localStorage.removeItem(KEY);
  } catch {
    // Then nothing is stored either.
  }
}

function read(): [string, number][] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(kept) ? kept.filter(isRecent) : [];
  } catch {
    return [];
  }
}

function isRecent(entry: unknown): entry is [string, number] {
  if (!Array.isArray(entry) || typeof entry[0] !== "string") return false;
  const age = Date.now() - entry[1];
  return age >= 0 && age < KEEP_MS;
}
