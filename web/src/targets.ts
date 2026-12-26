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

const namesakes = <T extends { name: string }>(list: T[], name: string) =>
  list.filter((item) => item.name === name);

/**
 * One entry per real device, whatever number of tabs it has open. The first of its peers is the tab
 * in use.
 */
export function listTargets(state: ServerState | null, peers: Peer[]): Target[] {
  const pageOf = (device: string) => peers.find((peer) => peer.device === device);
  const inUse = peers.filter((peer) => !peer.device || pageOf(peer.device) === peer);
  if (!state) return tellApart(inUse.map(directTarget));
  // A page that opens is known here a moment before the computer lists its device.
  const listed = new Set(state.devices.map(({ id }) => id)).add(state.me.id);
  const justOpened = inUse.flatMap(({ device, name }) =>
    device && !listed.has(device) ? [{ id: device, name, owner: false, online: true }] : [],
  );
  // In the order of the computer's list, so that no row moves when it is listed.
  const place = ({ name, id }: { name: string; id: string }) => `${name}\n${id}`;
  const others = [...state.devices, ...justOpened]
    .filter(({ id }) => id !== state.me.id)
    .sort((a, b) => (place(a) < place(b) ? -1 : 1));
  // The page open on the computer itself is not a second place to send to.
  const owners = others.filter((device) => device.owner);
  const onComputer = owners.find(({ id }) => pageOf(id)) ?? owners[0];
  const devices = others
    .filter((device) => device !== onComputer)
    .map(
      (device): Target => ({
        key: `device:${device.id}`,
        kind: device.owner ? "computer" : "device",
        name: device.name,
        recipient: { kind: "device", id: device.id },
        peerId: pageOf(device.id)?.id ?? null,
        online: device.online || pageOf(device.id) !== undefined,
      }),
    )
    // Pages on the computer come last.
    .sort((a, b) => Number(a.kind === "computer") - Number(b.kind === "computer"));
  const computer: Target = {
    key: COMPUTER,
    kind: "computer",
    name: state.computer,
    recipient: { kind: "computer" },
    peerId: (onComputer && pageOf(onComputer.id)?.id) ?? null,
    online: true,
  };
  const everyone: Target = {
    key: "everyone",
    kind: "everyone",
    name: "Everyone",
    recipient: { kind: "everyone" },
    peerId: null,
    online: true,
  };
  return tellApart([computer, ...devices, ...(devices.length > 0 ? [everyone] : [])]);
}

export const shownName = ({ name, mark }: Pick<Peer, "name" | "mark">): string =>
  mark ? `${name} ${mark}` : name;

export const COMPUTER = "computer";

const PEER = "peer:";

const directTarget = (peer: Peer): Target => ({
  key: `${PEER}${peer.id}`,
  kind: peer.computer ? "computer" : "device",
  name: shownName(peer),
  recipient: null,
  peerId: peer.id,
  online: true,
});

/** A short mark that a device with a common name also shows about itself. */
export const mark = (id: string) => `#${id.slice(0, 4).toUpperCase()}`;

function tellApart(targets: Target[]): Target[] {
  return targets.map((target) => {
    if (namesakes(targets, target.name).length === 1) return target;
    const id = target.recipient?.kind === "device" ? target.recipient.id : target.peerId;
    return id ? { ...target, name: `${target.name} ${mark(id)}` } : target;
  });
}

/** This device's name as others see it in their list. */
export function ownName({ me, devices }: ServerState): string {
  return namesakes(devices, me.name).length > 1 ? `${me.name} ${mark(me.id)}` : me.name;
}

/**
 * The key of a device that the computer knows. Without it a device has a new id after every
 * connection. Then nothing shows that it is the same one, because anyone can have its name.
 */
export const lastingKey = ({ key }: Target): string | undefined =>
  key.startsWith(PEER) ? undefined : key;

/**
 * The one that the page names before files are chosen, so that they go there without a question.
 * Only when nobody else is there: the computer, or a device that people connected themselves.
 */
export function namedTarget(targets: Target[], byHand: boolean): Target | undefined {
  const [only, ...others] = targets;
  if (!only || others.length > 0) return undefined;
  // Through the computer. Who sends directly picks that in the list.
  return byHand || (only.key === COMPUTER && !wayBefore()) ? only : undefined;
}

/** Devices that are away share one row, or the list pushes everything else off a phone's screen. */
export function foldAway(targets: Target[]): Target[] {
  const away = targets.filter(({ online }) => !online);
  const devices = targets.filter(({ key, kind }) => key !== COMPUTER && kind !== "everyone");
  // The row would take as much room as the device.
  return away.length === 1 && devices.length === 1 ? [] : away;
}

export interface Row {
  target: Target;
  /** It is not in the list any more. */
  isGone: boolean;
}

/** While the list is open every row stays where it is, and new ones come after them. */
export function keepPlaces(rows: Row[], targets: Target[]): Row[] {
  const known = new Set(rows.map(({ target }) => target.key));
  return [
    ...rows.map(({ target }) => {
      const now = targets.find(({ key }) => key === target.key);
      return { target: now ?? target, isGone: now === undefined };
    }),
    ...targets.filter(({ key }) => !known.has(key)).map((target) => ({ target, isGone: false })),
  ];
}

const WAY_KEY = "bumblebee.way";

/** Whether the person sent directly before, in this tab. */
export const wayBefore = (): boolean => sessionStorage.getItem(WAY_KEY) === "direct";

export const rememberWay = (isDirect: boolean): void =>
  sessionStorage.setItem(WAY_KEY, isDirect ? "direct" : "computer");
