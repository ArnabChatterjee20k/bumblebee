import type { DirectTransfer } from "./direct";

/**
 * The device that got connected after these files could not be sent, if it has the same name. That
 * doesn't prove that it is the same one, so the person decides.
 */
export function connectedSince(
  { unsent, peer }: Pick<DirectTransfer, "unsent" | "peer">,
  peers: { id: string; name: string }[],
): string | undefined {
  if (!unsent) return;
  const named = peers.filter(({ name }) => name === peer.name);
  const [only] = named;
  // With the same id it can have been there all the time, and that didn't help.
  return named.length === 1 && only?.id !== peer.id ? only?.id : undefined;
}
