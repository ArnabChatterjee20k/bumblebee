import type { ServerState, Transfer } from "./api";

/** Something that was on its way to this device when the page last saw it, and is gone. */
export interface Gone {
  transfer: Transfer;
  /** The name of who sent it, as it was then. */
  sender: string;
}

const MOST = 50;

/**
 * The computer forgets a transfer at once when it is stopped, or when its sender is removed. So
 * the page notices what is missing in the newer state.
 */
export function updateGone(
  gone: Gone[],
  before: ServerState | null,
  now: ServerState,
  /** Whoever stopped it on this page knows already. */
  removedHere: ReadonlySet<string>,
): Gone[] {
  // After a new pairing, or with another save folder, it is another list.
  if (!before || before.me.id !== now.me.id || before.saveFolder !== now.saveFolder) return [];
  const present = new Set(now.transfers.map(({ id }) => id));
  const news = before.transfers.flatMap((transfer): Gone[] => {
    const { id, sender, complete } = transfer;
    if (complete || sender === now.me.id || present.has(id) || removedHere.has(id)) return [];
    const name = before.devices.find((device) => device.id === sender)?.name;
    if (name === undefined) return [];
    return [{ transfer, sender: name }];
  });
  const known = new Set(before.transfers.map(({ id }) => id));
  const fresh = now.transfers.filter(({ id }) => !known.has(id));
  const isSentAgain = ({ transfer }: Gone) =>
    fresh.some(({ sender, label }) => sender === transfer.sender && label === transfer.label);
  return [...news, ...gone].filter((it) => !isSentAgain(it)).slice(0, MOST);
}

/** The page doesn't see everything, so the words are also true when some or all of it had arrived. */
export function goneText({ transfer, sender }: Gone, computer: string, saveDir: string | null) {
  return transfer.recipient.kind === "computer"
    ? `No longer on its way. If anything was saved, it’s in ${saveDir ?? `the save folder on ${computer}`}. If something is missing, ask ${sender} to send it again.`
    : `No longer on its way. If you still need it, ask ${sender} to send it again.`;
}
