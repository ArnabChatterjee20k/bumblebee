import type { Recipient, ServerState } from "./api";
import type { Peer } from "./direct";

/** Someone files can be sent to, through the computer, directly, or both. */
export interface Target {
  key: string;
  kind: "computer" | "device" | "everyone";
  name: string;
  recipient: Recipient | null;
  peerId: string | null;
  online: boolean;
}

const named = <T extends { name: string }>(list: T[], name: string) =>
  list.filter((item) => item.name === name);

/**
 * One entry per real device. The server and direct mode use different ids, so a device and a peer
 * are joined by name, but only when each name occurs once.
 */
export function listTargets(state: ServerState | null, peers: Peer[]): Target[] {
  if (!state) return peers.map(directTarget);
  const others = state.devices.filter((device) => device.id !== state.me.id);
  const twin = (name: string) => {
    const matches = named(peers, name);
    return matches.length === 1 && named(state.devices, name).length === 1 ? matches[0] : undefined;
  };
  const joined = new Set<Peer>();
  const targets: Target[] = [
    {
      key: "computer",
      kind: "computer",
      name: state.computer,
      recipient: { kind: "computer" },
      peerId: null,
      online: true,
    },
  ];
  for (const device of others) {
    const peer = twin(device.name);
    if (peer) joined.add(peer);
    targets.push({
      key: `device:${device.id}`,
      kind: "device",
      name: device.name,
      recipient: { kind: "device", id: device.id },
      peerId: peer?.id ?? null,
      online: device.online || peer !== undefined,
    });
  }
  // A single peer with our own name is this device in another tab.
  const self = twin(state.me.name);
  targets.push(...peers.filter((peer) => !joined.has(peer) && peer !== self).map(directTarget));
  if (others.length > 0) {
    targets.push({
      key: "everyone",
      kind: "everyone",
      name: "Everyone",
      recipient: { kind: "everyone" },
      peerId: null,
      online: true,
    });
  }
  return targets;
}

const directTarget = (peer: Peer): Target => ({
  key: `peer:${peer.id}`,
  kind: "device",
  name: peer.name,
  recipient: null,
  peerId: peer.id,
  online: true,
});

/** Keeps the choice while it exists. Peer ids change on every connection, so names help. */
export function findTarget(targets: Target[], chosen: Target | null): Target | undefined {
  if (!chosen) return undefined;
  const same = targets.find((target) => target.key === chosen.key);
  if (same || chosen.recipient) return same;
  const matches = named(targets, chosen.name);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Phones usually send to the computer; the computer itself sends to a phone. */
export function defaultTarget(targets: Target[], onComputer: boolean): Target | undefined {
  if (!onComputer) return targets[0];
  const devices = targets.filter((target) => target.kind === "device");
  return devices.find((device) => device.online) ?? devices[0];
}
