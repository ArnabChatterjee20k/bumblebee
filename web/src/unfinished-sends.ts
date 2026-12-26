import { useEffect, useRef, useState } from "preact/hooks";
import type { Direct, OutgoingFile } from "./direct";
import { directActive } from "./direct-transfers";
import { howChosen } from "./files";
import { lastingKey, type Target } from "./targets";

/** What this tab was sending directly, so that it can say how to go on after a reload. */
export interface UnfinishedSend {
  id: string;
  /** The name of the other device. */
  to: string;
  /** Its key in the list, when the computer knows it. A name can belong to someone else later. */
  key?: string;
  label: string;
  files: number;
  size: number;
  chosenAs: ReturnType<typeof howChosen>;
}

const KEY = "bumblebee.sending";

// Not localStorage: another tab must not think that what this one is sending has stopped.
const load = (): UnfinishedSend[] => JSON.parse(sessionStorage.getItem(KEY) ?? "[]");

/** Whether a newer send takes the place of an unfinished one. */
export const isSameSend = (earlier: UnfinishedSend, newer: UnfinishedSend) =>
  // Without the computer nobody knows more than the name, and then the person chose it by hand.
  (newer.key === undefined ? earlier.to === newer.to : earlier.key === newer.key) &&
  earlier.label === newer.label &&
  earlier.files === newer.files &&
  earlier.size === newer.size;

/** The device it was going to, only when that is certain. */
export const findReceiver = ({ key }: UnfinishedSend, targets: Target[]) =>
  key === undefined ? undefined : targets.find((target) => target.key === key);

export function useDirectSends(direct: Direct, targets: Target[]) {
  const [kept, setKept] = useState(load);
  const started = useRef(new Set<string>());
  useEffect(() => sessionStorage.setItem(KEY, JSON.stringify(kept)), [kept]);

  const { transfers } = direct.state;
  // They go on while the connect page is shown in place of this one.
  for (const { id } of transfers) if (kept.some((send) => send.id === id)) started.current.add(id);
  const over = kept
    .filter(({ id }) => {
      const transfer = transfers.find((other) => other.id === id);
      return started.current.has(id) && !(transfer && directActive(transfer));
    })
    .map(({ id }) => id);
  useEffect(() => {
    if (over.length > 0) setKept((kept) => kept.filter(({ id }) => !over.includes(id)));
  }, [over.join()]);

  const send = async (peerId: string, files: OutgoingFile[]) => {
    const target = targets.find((it) => it.peerId === peerId);
    await direct.send(peerId, files);
    const transfer = direct.state.transfers.find(
      ({ id, direction, peer }) =>
        direction === "send" && peer.id === peerId && !started.current.has(id),
    );
    if (!transfer) return;
    started.current.add(transfer.id);
    const { id, peer, label, size } = transfer;
    // Without a mark, which means nothing after a reload.
    const to = direct.state.peers.find((one) => one.id === peerId)?.name ?? peer.name;
    const unfinished: UnfinishedSend = {
      ...{ id, to, label, size },
      key: target && lastingKey(target),
      files: files.length,
      chosenAs: howChosen(files),
    };
    setKept((kept) => [...kept.filter((earlier) => !isSameSend(earlier, unfinished)), unfinished]);
  };

  return {
    send,
    /** From before the page was reloaded. */
    unfinished: kept.filter(({ id }) => !started.current.has(id)),
    forget: (id: string) => setKept((kept) => kept.filter((other) => other.id !== id)),
  };
}
