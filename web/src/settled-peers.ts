import { useEffect, useRef } from "preact/hooks";
import type { Peer } from "./direct";
import type { Session } from "./session";

/**
 * A new device is introduced a moment before the computer lists it, and then it would look as if
 * it could only be reached directly, or like another device with its name. So it counts once the
 * computer has been asked again.
 */
export function useSettledPeers(session: Session | null, peers: Peer[]) {
  const seen = useRef(new Map<string, number>());
  const key = ({ id, name }: Peer) => `${id} ${name}`;
  const now = Date.now();
  seen.current = new Map(
    peers.map((peer) => [key(peer), seen.current.get(key(peer)) ?? now] as const),
  );
  const isKnown = (peer: Peer) =>
    !session || (seen.current.get(key(peer)) ?? now) <= session.stateAskedAt;
  const known = peers.filter(isKnown);
  const isReachable = session?.reachable ?? true;
  const newcomers = isReachable
    ? peers
        .filter((peer) => !isKnown(peer))
        .map(key)
        .join()
    : "";
  useEffect(() => {
    if (newcomers) void session?.refresh();
  }, [newcomers]);
  return {
    /** For the list. While the computer can't be asked, waiting for it is no use. */
    shown: isReachable ? known : peers,
    /** The computer has said since who they are. */
    known,
  };
}
