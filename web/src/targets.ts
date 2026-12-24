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

export const COMPUTER = "computer";

const directTarget = (peer: Peer): Target => ({
  key: `peer:${peer.id}`,
  kind: "device",
  name: peer.name,
  recipient: null,
  peerId: peer.id,
  online: true,
});

/** A short mark that a device with a common name also shows about itself. */
export const mark = (id: string) => `#${id.slice(0, 4).toUpperCase()}`;

function tellApart(targets: Target[]): Target[] {
  return targets.map((target) => {
    if (named(targets, target.name).length === 1) return target;
    const id = target.recipient?.kind === "device" ? target.recipient.id : target.peerId;
    return id ? { ...target, name: `${target.name} ${mark(id)}` } : target;
  });
}

/** This device's name as others see it in their list. */
export function ownName({ me, devices }: ServerState): string {
  return named(devices, me.name).length > 1 ? `${me.name} ${mark(me.id)}` : me.name;
}

/** Who files go to. It stays as it is while the device is away. */
export interface Choice {
  target: Target;
  /** The person picked the direct way, or a device that was only there directly. */
  direct: boolean;
  /** Its place in the list. */
  position: number;
  /** Nobody chose it yet, so something else may be offered when it is removed. */
  isDefault?: boolean;
}

export interface CurrentChoice {
  choice: Choice;
  /** The list to show. */
  targets: Target[];
  /** Files can go there right now. */
  ready: boolean;
  /** The computer no longer knows it, so waiting for it is no use. */
  removed: boolean;
}

/** Only when the person wants it, or when no computer can pass the files on. */
export const goesDirectly = ({ target, direct }: Choice) => direct || target.recipient === null;

export const choose = (target: Target, direct = false): Choice => ({
  target,
  direct,
  position: 0,
});

/**
 * Finds the choice in a newer list. When it is gone it keeps its row, and it is not ready: files
 * must never go to someone else or another way than the one on the screen.
 */
export function follow(
  choice: Choice,
  targets: Target[],
  /** A computer lists its devices also while they are away, so one that is missing was removed. */
  listsAway = false,
): CurrentChoice {
  const target = findTarget(targets, choice.target);
  if (!target && (listsAway || choice.target.recipient))
    return { choice, targets, ready: false, removed: true };
  if (!target) {
    const gone = { ...choice.target, online: false };
    const { position } = choice;
    return {
      choice: { ...choice, target: gone },
      targets: [...targets.slice(0, position), gone, ...targets.slice(position)],
      ready: false,
      removed: false,
    };
  }
  return {
    choice: { ...choice, target, position: targets.indexOf(target) },
    targets,
    ready: (goesDirectly({ ...choice, target }) ? target.peerId : target.recipient) !== null,
    removed: false,
  };
}

/** What is chosen now. `first` is the default. */
export function currentChoice(
  chosen: Choice | null,
  targets: Target[],
  first: Target | undefined,
  listsAway = false,
): CurrentChoice | null {
  const current = chosen && follow(chosen, targets, listsAway);
  if (current && !(current.removed && chosen.isDefault)) return current;
  return first ? follow({ ...choose(first), isDefault: true }, targets) : null;
}

/** Peer ids change on every connection, so a peer is also found by its name. */
function findTarget(targets: Target[], chosen: Target): Target | undefined {
  const same = targets.find((target) => target.key === chosen.key);
  if (same || chosen.recipient) return same;
  const matches = named(targets, chosen.name).filter(({ kind }) => kind === "device");
  return (
    targets.find((target) => target.peerId === chosen.peerId) ??
    (matches.length === 1 ? matches[0] : undefined)
  );
}

/** Files go to the computer unless the person chose someone. Another person is never a default. */
export const defaultTarget = (targets: Target[]): Target | undefined =>
  targets.find(({ key }) => key === COMPUTER);

/**
 * Devices that are away share one row, or the list pushes everything else off a phone's screen.
 * The chosen one stays out of it, because people have to see who gets the files.
 */
export function foldAway(targets: Target[], chosen: string | undefined): Target[] {
  const away = targets.filter(({ online }) => !online);
  const devices = targets.filter(({ key, kind }) => key !== COMPUTER && kind !== "everyone");
  // The row would take as much room as the device.
  if (away.length === 1 && devices.length === 1) return [];
  return away.filter(({ key }) => key !== chosen);
}

const CHOICE_KEY = "bumblebee.recipient";

/** Who was chosen in this tab before it was reloaded. */
export interface EarlierChoice {
  /** Missing when it can't be found again for certain. */
  key?: string;
  name: string;
  direct: boolean;
}

export function rememberChoice({ target, direct }: Choice): void {
  const { name, recipient } = target;
  // Peer ids change with every connection, and a name can belong to someone else by then.
  const key = recipient ? target.key : undefined;
  sessionStorage.setItem(CHOICE_KEY, JSON.stringify({ key, name, direct } satisfies EarlierChoice));
}

export const earlierChoice = (): EarlierChoice | null =>
  JSON.parse(sessionStorage.getItem(CHOICE_KEY) ?? "null");

export function findEarlier(earlier: EarlierChoice, targets: Target[]): Choice | undefined {
  const target = targets.find(({ key }) => key === earlier.key);
  return target && choose(target, earlier.direct);
}
