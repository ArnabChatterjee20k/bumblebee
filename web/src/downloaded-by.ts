import type { ServerState, Transfer } from "./api";

/**
 * Tells the sender where the files arrived, or null when that is nowhere yet. Whether they were kept
 * can't be known: the browser there may still ask.
 */
export function downloadedText(transfer: Transfer, state: ServerState): string | null {
  const { recipient, downloadedBy = [] } = transfer;
  // Where it was saved matters more.
  if (recipient.kind === "computer") return null;
  const names = state.devices.flatMap(({ id, name }) => (downloadedBy.includes(id) ? [name] : []));
  if (names.length === 0) return null;
  const who = names.length > 2 ? `${names.length} devices` : names.join(" and ");
  if (recipient.kind === "device") return `Sent. Everything arrived at ${who}.`;
  return `Sent. Everything arrived at ${who}. Other devices can still download it, until you remove it.`;
}
