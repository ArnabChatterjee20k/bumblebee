import { useEffect, useRef, useState } from "preact/hooks";
import type { Direct, DirectTransfer, OutgoingFile } from "./direct";
import { directActive } from "./direct-transfers";
import { howChosen } from "./files";

/** What this tab was sending directly, so that it can say how to go on after a reload. */
export interface UnfinishedSend {
  id: string;
  /** The name of the other device. Its id changes with every connection. */
  to: string;
  label: string;
  files: number;
  size: number;
  chosenAs: ReturnType<typeof howChosen>;
}

const KEY = "bumblebee.sending";

// Not localStorage: another tab must not think that what this one is sending has stopped.
const load = (): UnfinishedSend[] => JSON.parse(sessionStorage.getItem(KEY) ?? "[]");

export const isSameSend = (kept: UnfinishedSend, { peer, label, files, size }: DirectTransfer) =>
  kept.to === peer.name && kept.label === label && kept.files === files && kept.size === size;

export function useDirectSends(direct: Direct) {
  const [kept, setKept] = useState(load);
  const started = useRef(new Set<string>());
  useEffect(() => sessionStorage.setItem(KEY, JSON.stringify(kept)), [kept]);

  const { transfers } = direct.state;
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
    await direct.send(peerId, files);
    const transfer = direct.state.transfers.find(
      ({ id, direction, peer }) =>
        direction === "send" && peer.id === peerId && !started.current.has(id),
    );
    if (!transfer) return;
    started.current.add(transfer.id);
    const { id, peer, label, size } = transfer;
    const unfinished = {
      ...{ id, to: peer.name, label, size },
      files: files.length,
      chosenAs: howChosen(files),
    };
    setKept((kept) => [...kept.filter((earlier) => !isSameSend(earlier, transfer)), unfinished]);
  };

  return {
    send,
    /** From before the page was reloaded. */
    unfinished: kept.filter(({ id }) => !started.current.has(id)),
    forget: (id: string) => setKept((kept) => kept.filter((other) => other.id !== id)),
  };
}
