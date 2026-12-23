import type { IntroducedPeer } from "./introducer";

/**
 * The device a person chose. When its page connects again it has a new id. It is only followed
 * when there is no doubt that it is the same one, because files must never go to another.
 */
export class ChosenDevice {
  /** Another device could be mistaken for it. */
  private hasRival = false;
  /** Those that came after it was gone, by id. */
  private readonly successors = new Set<string>();

  constructor(
    private readonly chosen: IntroducedPeer,
    /** Tabs of this browser are in it. They know the same rooms, but are no rivals. */
    private readonly ownRoom: string,
    peers: IntroducedPeer[],
  ) {
    this.look(peers);
  }

  /** Call it whenever devices come or go. */
  look(peers: IntroducedPeer[]): void {
    const isHere = peers.some(({ id }) => id === this.chosen.id);
    for (const peer of peers) {
      const isSimilar = peer.name === this.chosen.name || this.sharesRoom(peer);
      if (peer.id === this.chosen.id || !isSimilar || peer.rooms.includes(this.ownRoom)) continue;
      if (isHere) this.hasRival = true;
      else this.successors.add(peer.id);
    }
  }

  /** The device as it is now. Null when it is gone, or when nobody can tell which one it is. */
  find(peers: IntroducedPeer[]): IntroducedPeer | null {
    const same = peers.find(({ id }) => id === this.chosen.id);
    if (same) return same;
    if (this.hasRival || this.successors.size !== 1) return null;
    // Anyone can take its name, but only devices that were connected on purpose know the room.
    const isIt = (peer: IntroducedPeer) =>
      this.successors.has(peer.id) && peer.name === this.chosen.name && this.sharesRoom(peer);
    return peers.find(isIt) ?? null;
  }

  private sharesRoom({ rooms }: IntroducedPeer): boolean {
    return rooms.some((room) => this.chosen.rooms.includes(room));
  }
}
