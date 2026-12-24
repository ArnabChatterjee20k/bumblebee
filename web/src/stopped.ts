import type { ServerState, Transfer } from "./api";

/** Something that was on its way to this device and never arrived. */
export interface Stopped {
  transfer: Transfer;
  /** The name of who sent it, as it was then. */
  sender: string;
  senderIsGone: boolean;
}

/**
 * The computer forgets a transfer at once when it is stopped, or when its sender is removed. So
 * the page notices what is missing in the newer state.
 */
export function updateStopped(
  stopped: Stopped[],
  before: ServerState | null,
  now: ServerState,
  /** Whoever stopped it on this page knows already. */
  removedHere: ReadonlySet<string>,
): Stopped[] {
  // After a new pairing it is somebody else's list.
  if (before?.me.id !== now.me.id) return [];
  const present = new Set(now.transfers.map(({ id }) => id));
  const news = before.transfers.flatMap((transfer): Stopped[] => {
    const { id, sender, complete } = transfer;
    if (complete || sender === now.me.id || present.has(id) || removedHere.has(id)) return [];
    const name = before.devices.find((device) => device.id === sender)?.name;
    if (name === undefined) return [];
    const senderIsGone = !now.devices.some((device) => device.id === sender);
    return [{ transfer, sender: name, senderIsGone }];
  });
  const known = new Set(before.transfers.map(({ id }) => id));
  const fresh = now.transfers.filter(({ id }) => !known.has(id));
  const isSentAgain = ({ transfer }: Stopped) =>
    fresh.some(({ sender, label }) => sender === transfer.sender && label === transfer.label);
  return [...news, ...stopped].filter((it) => !isSentAgain(it));
}

export const stoppedText = ({ sender, senderIsGone }: Stopped, computer: string): string =>
  senderIsGone
    ? `Stopped. ${sender} is no longer connected to ${computer}.`
    : `Stopped before all of it arrived. If you still want it, ask ${sender} to send it again.`;
