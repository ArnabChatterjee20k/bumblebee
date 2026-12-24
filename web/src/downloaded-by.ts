import type { ServerState, Transfer } from "./api";

/** Tells the sender who has the files, or null while nobody has. */
export function downloadedText(transfer: Transfer, state: ServerState): string | null {
  const { recipient, downloadedBy = [] } = transfer;
  const names = state.devices.flatMap(({ id, name }) => (downloadedBy.includes(id) ? [name] : []));
  if (names.length === 0) return null;
  const who = names.length > 2 ? `${names.length} devices` : names.join(" and ");
  if (recipient.kind === "device") return `Sent. ${who} has downloaded it.`;
  return `Sent. Downloaded by ${who}. Other devices still can, until you remove it.`;
}
