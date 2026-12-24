import type { ReconnectKey } from "./messages";

const NAME = "bumblebee-sending";

type Kept = ReconnectKey & { transfer: string };

/**
 * Keys of what this tab is sending. They last over a reload, so the other device need not accept
 * again, and are gone when the tab is closed.
 */
export function keptKeys(transfer: string): ReconnectKey[] {
  return read().filter((key) => key.transfer === transfer);
}

export function keepKey(transfer: string, { tag, secret }: ReconnectKey): void {
  write([...read().filter((key) => key.tag !== tag), { transfer, tag, secret }]);
}

export function forgetKey({ tag }: ReconnectKey): void {
  write(read().filter((key) => key.tag !== tag));
}

function read(): Kept[] {
  try {
    return JSON.parse(sessionStorage.getItem(NAME) ?? "[]");
  } catch {
    return []; // some browsers forbid it
  }
}

function write(keys: Kept[]): void {
  try {
    sessionStorage.setItem(NAME, JSON.stringify(keys));
  } catch {
    // Then the other device has to accept again after a reload.
  }
}
