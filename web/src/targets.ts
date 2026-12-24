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

const PEER = "peer:";

const directTarget = (peer: Peer): Target => ({
  key: `${PEER}${peer.id}`,
  kind: peer.computer ? "computer" : "device",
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

/** Who files go to. */
export interface Choice {
  target: Target;
  /** The person picked the direct way, or a device that was only there directly. */
  direct: boolean;
  /** Nobody chose it yet, so something else may be offered when it is removed. */
  isDefault?: boolean;
}

export interface CurrentChoice {
  choice: Choice;
  /** The list to show. */
  targets: Target[];
  /** Files can go there right now. */
  ready: boolean;
  /** It is not in the list any more, so the person has to choose again. */
  removed: boolean;
}

/** Only when the person wants it, or when no computer can pass the files on. */
export const goesDirectly = ({ target, direct }: Choice) => direct || target.recipient === null;

export const choose = (target: Target, direct = false): Choice => ({
  target,
  direct,
});

/** Finds the choice in a newer list. Files must never go to someone else than on the screen. */
export function follow(choice: Choice, targets: Target[]): CurrentChoice {
  const target = targets.find(({ key }) => key === choice.target.key);
  if (!target) return { choice, targets, ready: false, removed: true };
  return {
    choice: { ...choice, target },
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
): CurrentChoice | null {
  const current = chosen && follow(chosen, targets);
  if (current && !(current.removed && chosen.isDefault)) return current;
  return first ? follow({ ...choose(first), isDefault: true }, targets) : null;
}

/**
 * The key of a device that the computer knows. Without it a device has a new id after every
 * connection. Then nothing shows that it is the same one, because anyone can have its name.
 */
export const lastingKey = ({ key }: Target): string | undefined =>
  key.startsWith(PEER) ? undefined : key;

/** Files go to the computer unless the person chose someone. Another person is never a default. */
export const defaultTarget = (targets: Target[]): Target | undefined =>
  targets.find(({ key }) => key === COMPUTER);

export const onlyTarget = (targets: Target[]): Target | undefined =>
  targets.length === 1 ? targets[0] : undefined;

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
  const earlier: EarlierChoice = { key: lastingKey(target), name: target.name, direct };
  sessionStorage.setItem(CHOICE_KEY, JSON.stringify(earlier));
}

export const earlierChoice = (): EarlierChoice | null =>
  JSON.parse(sessionStorage.getItem(CHOICE_KEY) ?? "null");

export function findEarlier(earlier: EarlierChoice, targets: Target[]): Choice | undefined {
  const target = targets.find(({ key }) => key === earlier.key);
  return target && choose(target, earlier.direct);
}
