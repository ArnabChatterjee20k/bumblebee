import { useEffect, useRef } from "preact/hooks";
import type { Peer } from "./direct";
import type { Session } from "./session";

/**
 * A new device is introduced a moment before the computer lists it, and then it would look as if
 * it could only be reached directly. So it counts once the computer has been asked again.
 */
export function useSettledPeers(session: Session | null, peers: Peer[]): Peer[] {
  const seen = useRef(new Map<string, number>());
  const key = ({ id, name }: Peer) => `${id} ${name}`;
  const now = Date.now();
  seen.current = new Map(
    peers.map((peer) => [key(peer), seen.current.get(key(peer)) ?? now] as const),
  );
  const isSettled = (peer: Peer) =>
    !session?.reachable || (seen.current.get(key(peer)) ?? now) <= session.stateAskedAt;
  const arriving = peers.filter((peer) => !isSettled(peer));
  const newcomers = arriving.map(key).join();
  useEffect(() => {
    if (newcomers) void session?.refresh();
  }, [newcomers]);
  return peers.filter(isSettled);
}
