import { useEffect } from "preact/hooks";
import type { Peer } from "./direct";

const KEY = "bumblebee.known";
const MAX = 100;

/** Names of devices that were connected with a code before, also of those that are away. */
export function knownDevices(): string[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "[]");
  } catch {
    return [];
  }
}

const save = (names: string[]) =>
  localStorage.setItem(KEY, JSON.stringify([...new Set(names)].slice(0, MAX)));

export const forgetKnown = (name: string) => save(knownDevices().filter((known) => known !== name));

export function useKnownDevices(peers: Peer[]): void {
  const names = peers.filter(({ paired }) => paired).map(({ name }) => name);
  useEffect(() => {
    if (names.length > 0) save([...names, ...knownDevices()]);
  }, [JSON.stringify(names)]);
}
