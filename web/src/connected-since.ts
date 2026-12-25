import type { DirectTransfer, Peer } from "./direct";

/**
 * The device that got connected after the one for these files was lost, if it has the same name.
 * That doesn't prove that it is the same one, so the person decides.
 */
export function connectedSince(
  { unsent, peer }: Pick<DirectTransfer, "unsent" | "peer">,
  peers: Peer[],
): Peer | undefined {
  if (!unsent || peers.some(({ id }) => id === peer.id)) return;
  const [only, ...others] = peers.filter(({ couldBe }) => couldBe?.includes(peer.id));
  return others.length === 0 ? only : undefined;
}
