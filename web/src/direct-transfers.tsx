import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { connectedSince } from "./connected-since";
import { ConnectionDetails } from "./connection-details";
import { ConnectionHints } from "./connection-hints";
import { afterDownload, shortKeepHint } from "./device-name";
import type {
  DeletedSpace,
  Direct,
  DirectState,
  DirectTransfer,
  OutgoingFile,
  StoredFiles,
} from "./direct";
import { formatSize, percent } from "./format";
import { useSettling } from "./settling";
import { stayHint } from "./standstill";
import { shownName, type Target } from "./targets";
import { TransferCard } from "./transfer-card";
import { ChooseButton, ConfirmButton, errorText, FieldForm } from "./ui";
import { findReceiver, type UnfinishedSend } from "./unfinished-sends";

const ENDED = ["done", "declined", "cancelled", "failed"];

export const directActive = ({ status }: DirectTransfer) => !ENDED.includes(status);

/** It waits for its connection, but the person may already have the files. So nothing urges them. */
export const isMaybeUnneeded = ({ status, arrivedFrom }: DirectTransfer) =>
  status === "reconnecting" && arrivedFrom !== null;

/** Someone who looks at the other device has seen the question by then. */
const ASKED_LONG_AFTER = 15_000;

/**
 * Whether the other person has not answered for a while. The page there can be alive and out of
 * sight, and nothing tells.
 */
function useAskedLong({ id, direction, status, message }: DirectTransfer): boolean {
  const asks = direction === "send" && status === "waiting" && !message;
  const [isLong, setLong] = useState(false);
  useEffect(() => {
    setLong(false);
    if (!asks) return;
    const timer = setTimeout(() => setLong(true), ASKED_LONG_AFTER);
    return () => clearTimeout(timer);
  }, [id, asks]);
  return asks && isLong;
}

/** The folders people chose when they accepted, by transfer. */
const chosenFolders = new Map<string, string>();

/** Said early, because the browser asks as soon as everything is here. */
const keepHintFor = (transfer: DirectTransfer) =>
  transfer.savedTo === "downloads" ? (shortKeepHint(transfer) ?? "") : "";

/** Only a chosen folder is sure to have it. What a browser does with a download can't be seen. */
function arrivedAt(transfer: DirectTransfer): string {
  if (transfer.savedTo === "folder") {
    const folder = chosenFolders.get(transfer.id);
    return folder ? `Saved in the folder “${folder}” you chose` : "Saved in the folder you chose";
  }
  return `Arrived. ${afterDownload(transfer)}`;
}

export function directStatus(transfer: DirectTransfer): string {
  const { direction, status, peer, message } = transfer;
  const sending = direction === "send";
  switch (status) {
    case "connecting":
      return message ?? `Connecting to ${peer.name}…`;
    case "waiting":
      if (sending && message) return message;
      return sending ? `Waiting for ${peer.name} to accept` : `${peer.name} wants to send you this`;
    case "pinNeeded":
      return sending ? `${peer.name} asks for a PIN` : `Waiting for ${peer.name} to enter your PIN`;
    case "active":
      if (message) return message;
      return `${sending ? "Sending" : "Receiving"}. ${stayHint(true)} ${keepHintFor(transfer)}`.trim();
    case "paused":
      return "Paused";
    case "reconnecting":
      if (isMaybeUnneeded(transfer)) {
        return `The same files have arrived from a device called ${transfer.arrivedFrom?.name}. This earlier try can still go on. If you don’t need it, tap Cancel.`;
      }
      if (message) return message;
      return sending
        ? "Connection lost. Trying again…"
        : `Connection lost. Trying again… If ${peer.name} closed the page, they can choose the same files again to continue.`;
    case "saving":
      return "Putting the files together…";
    case "done":
      return sending ? `Everything arrived at ${peer.name}` : arrivedAt(transfer);
    case "declined":
      return sending ? `${peer.name} said no` : "Declined";
    case "cancelled":
      return transfer.held > 0
        ? `Cancelled. ${peer.name} can send the same files again to continue. What arrived is kept for 7 days.`
        : "Cancelled";
    case "failed":
      return message ?? "Something went wrong.";
  }
}

/** The sender opened the page again and goes on, so it is not a new file. */
const arrivedText = ({ transferred, size }: DirectTransfer) =>
  transferred > 0 ? `${percent(transferred, size)}% of it is here already.` : null;

/** The page was reloaded while sending directly, so the browser no longer has the files. */
export function UnfinishedSendCard(props: {
  unfinished: UnfinishedSend;
  /** Whom the computer knows for certain. */
  targets: Target[];
  /** Also those that came while the computer can't be reached. */
  shownTargets: Target[];
  inServerMode: boolean;
  /** Devices don't find each other again by themselves. */
  connectsByHand: boolean;
  onSend: (peerId: string, files: OutgoingFile[]) => Promise<void>;
  onForget: () => void;
}) {
  const { unfinished, targets, shownTargets, inServerMode, onSend, onForget } = props;
  const { label, chosenAs } = unfinished;
  const [problem, setProblem] = useState<string | null>(null);
  const receiver = findReceiver(unfinished, targets);
  const to = receiver?.name ?? unfinished.to;
  const peerId = receiver?.peerId;
  const isHere = findReceiver(unfinished, shownTargets)?.peerId;
  const kind = chosenAs === "folder" ? "folder" : "files";
  const byHand = `Not finished. To continue, ${
    chosenAs === "mixed"
      ? "drop the same files and folders on this page again"
      : `choose the same ${kind} again under “Send”`
  }, then ${inServerMode ? "“Directly” and " : ""}${to}.`;
  const status = () => {
    if (problem) return problem;
    if (props.connectsByHand && !shownTargets.some(({ name }) => name === to)) {
      return `Not finished. To continue, choose the same files again under “Send”, and connect ${to} again.`;
    }
    if (receiver && !isHere) return `Not finished. To continue, open bumblebee on ${to} too.`;
    if (!peerId || chosenAs === "mixed") return byHand;
    return `Not finished. Choose the same ${kind} again to continue.`;
  };
  const continueWith = (files: OutgoingFile[]) => {
    const size = files.reduce((sum, { file }) => sum + file.size, 0);
    if (!peerId || files.length !== unfinished.files || size !== unfinished.size) {
      return setProblem(
        `Those are different files. Choose “${label}” again, or send them with the buttons under “Send”.`,
      );
    }
    onSend(peerId, files).catch((error) => setProblem(errorText(error)));
  };
  return (
    <TransferCard
      label={label}
      who={`To ${to}, directly`}
      files={unfinished.files}
      size={unfinished.size}
      status={status()}
      problem={problem !== null}
      progress={null}
    >
      <div class="actions">
        {peerId && chosenAs !== "mixed" && (
          <ChooseButton
            folder={chosenAs === "folder"}
            class="button primary"
            label={`Choose the same ${kind}`}
            onChoose={continueWith}
            onProblem={setProblem}
          />
        )}
        <button type="button" class="button quiet" onClick={onForget}>
          Remove from list
        </button>
      </div>
    </TransferCard>
  );
}

/**
 * With codes that were scanned nobody can get in between, because they say whose connection it is.
 * One that was sent as a link could have been changed on the way.
 */
const CheckNumber = (props: { isFolded: boolean; children: ComponentChildren }) =>
  props.isFolded ? (
    <details>
      <summary>Check that it’s them</summary>
      <p class="check-number">{props.children}</p>
    </details>
  ) : (
    <p class="check-number">{props.children}</p>
  );

function storedText(stored: StoredFiles): string {
  const { from, size, arrived, bytes, downloaded } = stored;
  if (downloaded) {
    return `Arrived. ${afterDownload(stored)} This browser still has a copy of ${formatSize(bytes)}. You can delete it once the download is there.`;
  }
  const next = from
    ? `To continue, ${from} can send the same files again.`
    : "To continue, send the same files again.";
  return `Not finished. ${formatSize(arrived)} of ${formatSize(size)} arrived. ${next} What arrived is kept for 7 days.`;
}

/** What else takes space in this browser and could make room for this one. */
export const othersHolding = (
  { transfers, stored }: Pick<DirectState, "transfers" | "stored">,
  { id: own }: DirectTransfer,
) => [
  ...transfers
    .filter(({ id, held }) => id !== own && held > 0)
    .map(({ id, label, held }) => ({ id, label, bytes: held, isStored: false })),
  ...stored.map(({ id, label, bytes }) => ({ id, label, bytes, isStored: true })),
];

/** The way out is on the card that says there is no space, wherever the others are in the list. */
function MakeSpace({ transfer, direct }: { transfer: DirectTransfer; direct: Direct }) {
  const [problem, setProblem] = useState<string | null>(null);
  const [deleted, setDeleted] = useState(0);
  const others = othersHolding(direct.state, transfer);
  return (
    <>
      {deleted > 0 && !directActive(transfer) && (
        <p role="status">{deletedText(transfer, deleted, direct.state.deletedSpace)}</p>
      )}
      {others.length > 0 && (
        <p>This page still keeps files from before. Deleting them here makes space:</p>
      )}
      <div class="actions">
        {others.map(({ id, label, bytes, isStored }) => (
          <ConfirmButton
            key={id}
            label={`Delete “${label}” (${formatSize(bytes)})`}
            question={`Delete ${formatSize(bytes)}?`}
            prominent
            explanation="Only this page’s copy goes. What you saved or downloaded stays."
            onConfirm={() => {
              const deleting = isStored ? direct.deleteStored(id) : direct.dismiss(id);
              deleting.then(
                () => setDeleted((before) => before + bytes),
                () => setProblem(NOT_DELETED),
              );
            }}
          />
        ))}
      </div>
      {problem && (
        <p class="error" role="alert">
          {problem}
        </p>
      )}
    </>
  );
}

/** Only says that it can be sent again when that is true. */
export function deletedText(
  { shortBy, peer }: DirectTransfer,
  deleted: number,
  space: DeletedSpace,
): string {
  if (deleted < shortBy) {
    return `Deleted. It needs ${formatSize(shortBy - deleted)} more than there is now.`;
  }
  if (space === "awaited") return "Deleted. The browser needs a moment until the space is free…";
  return space === "free"
    ? `Deleted. ${peer.name} can send these files again now.`
    : `Deleted. ${peer.name} can try again.`;
}

const whatCancelDeletes = ({ savedTo }: DirectTransfer) =>
  savedTo === "folder"
    ? "Files already saved in the folder stay. The rest of what arrived is deleted."
    : "What arrived so far is deleted.";

const NOT_DELETED = "This could not be deleted. Close other tabs with this page and try again.";

/** From before this page was reloaded. */
export function StoredCard({ stored, direct }: { stored: StoredFiles; direct: Direct }) {
  const { id, label, from, files, size, bytes } = stored;
  const [deleting, setDeleting] = useState<"no" | "now" | "failed">("no");
  const failed = deleting === "failed";
  const remove = () => {
    setDeleting("now");
    direct.deleteStored(id).catch(() => setDeleting("failed"));
  };
  const status = {
    no: storedText(stored),
    now: "Deleting…",
    failed: NOT_DELETED,
  }[deleting];
  return (
    <TransferCard
      label={label}
      who={from ? `From ${from}, directly` : undefined}
      files={files}
      size={size}
      status={status}
      problem={failed}
      progress={null}
    >
      {deleting !== "now" && (
        <div class="actions">
          <ConfirmButton
            label={`${stored.downloaded ? "Delete the copy" : "Delete what arrived"} (${formatSize(bytes)})`}
            question={`Delete ${formatSize(bytes)}?`}
            onConfirm={remove}
          />
        </div>
      )}
    </TransferCard>
  );
}

const nowHere = (name: string) =>
  `Not sent yet. A device named ${name} is connected now. If it’s the right one, send this to it.`;

export function DirectCard(props: {
  transfer: DirectTransfer;
  direct: Direct;
  /** People connected the devices themselves. */
  byHand: boolean;
  /** `to`: the device to send to, without another question. */
  onSendAgain?: (transfer: DirectTransfer, to?: string) => void;
  onConnectAgain?: () => void;
}) {
  const { transfer, direct, byHand, onSendAgain, onConnectAgain } = props;
  const { id, direction, peer, status, checkNumber, numberMissing } = transfer;
  const [problem, setProblem] = useState<string | null>(null);
  const sending = direction === "send";
  const here = onSendAgain && connectedSince(transfer, direct.state.peers);
  const settling = useSettling(`${status} ${here?.id} ${isMaybeUnneeded(transfer)}`);
  const isAskedLong = useAskedLong(transfer);
  const asksMe = !sending && status === "waiting";
  const isUnfinished = transfer.held > 0 && status !== "done";
  // The copy for it is deleted after an hour.
  const canDownloadAgain =
    status === "done" &&
    transfer.savedTo === "downloads" &&
    (transfer.held > 0 || transfer.size === 0);
  const started = ["active", "paused", "reconnecting", "saving"].includes(status);

  const accept = (folder?: FileSystemDirectoryHandle) => {
    if (folder) chosenFolders.set(id, folder.name);
    else chosenFolders.delete(id);
    return direct.accept(id, folder).then(
      () => setProblem(null),
      (error) => setProblem(errorText(error)),
    );
  };
  const acceptIntoFolder = async () => {
    let folder: FileSystemDirectoryHandle | undefined;
    try {
      folder = await window.showDirectoryPicker?.({ mode: "readwrite" });
    } catch {
      return; // They closed the picker.
    }
    await accept(folder);
  };

  return (
    <TransferCard
      intro={asksMe ? `${peer.name} wants to send you` : undefined}
      label={transfer.label}
      who={asksMe ? undefined : `${sending ? "To" : "From"} ${peer.name}, directly`}
      files={transfer.files}
      size={transfer.size}
      reveal={sending}
      status={
        problem ?? (asksMe ? (transfer.message ?? arrivedText(transfer)) : directStatus(transfer))
      }
      problem={
        problem !== null ||
        (asksMe && transfer.lacksSpace) ||
        status === "failed" ||
        (status === "reconnecting" && !isMaybeUnneeded(transfer))
      }
      progress={
        started
          ? {
              done: transfer.transferred,
              size: transfer.size,
              speed: transfer.speed,
              moving: status === "active",
            }
          : null
      }
      {...(here ? { status: nowHere(shownName(here)), problem: false } : {})}
    >
      {checkNumber && (status === "waiting" || status === "pinNeeded") && (
        <CheckNumber isFolded={byHand}>
          <strong>{checkNumber.replace(/^(\d{3})(\d{3})$/, "$1 $2")}</strong>
          <span>
            {peer.name} should show the same number. If you want to check, compare them before{" "}
            {sending ? `${peer.name} accepts` : "you accept"}. If they differ, someone may be in
            between: press {sending ? "Cancel" : "Decline"}.
          </span>
        </CheckNumber>
      )}
      {numberMissing && directActive(transfer) && (
        <p class="check-number">
          No check number: {peer.name} did not take part in making one. Its page may be from an
          earlier version, or someone may be in between. Reload the page on both devices and send
          again. If it is still missing then, don’t {sending ? "send it" : "accept"}.
        </p>
      )}
      {sending && status === "pinNeeded" && (
        <>
          <FieldForm
            label={`PIN for ${peer.name}`}
            action="Send PIN"
            exact
            maxLength={12}
            onSubmit={(pin) => direct.submitPin(id, pin)}
          />
          {transfer.message && (
            <p class="error" role="alert">
              {transfer.message}
            </p>
          )}
        </>
      )}
      {transfer.unsent === "unreached" && !here && (
        <>
          <ConnectionHints problem={transfer.message} other={peer.name} />
          <ConnectionDetails />
        </>
      )}
      {!sending && transfer.lacksSpace && <MakeSpace transfer={transfer} direct={direct} />}
      {transfer.isForgotten && directActive(transfer) && (
        <p class="hint">
          Keep this page open until everything has arrived. This browser can’t store anything more
          for this page, so after a reload it would start from the beginning.
        </p>
      )}
      {isAskedLong && (
        <p class="hint">
          Does {peer.name} show no question? Turn its screen on and open the bumblebee page there.
          {onSendAgain && " If still nothing comes, connect again."}
        </p>
      )}
      <div class={`actions ${settling}`}>
        {asksMe && (
          <>
            {!transfer.lacksSpace && (
              <button type="button" class="button primary" onClick={() => accept()}>
                Accept
              </button>
            )}
            {transfer.transferred > 0 ? (
              <ConfirmButton
                label="Decline"
                question="Decline and delete?"
                explanation="What this page already has of it is deleted."
                prominent
                onConfirm={() => direct.decline(id)}
              />
            ) : (
              <button type="button" class="button" onClick={() => direct.decline(id)}>
                Decline
              </button>
            )}
            {window.showDirectoryPicker && (
              <button
                type="button"
                class={transfer.lacksSpace ? "button primary" : "button"}
                onClick={acceptIntoFolder}
              >
                Accept into folder…
              </button>
            )}
          </>
        )}
        {status === "active" && (
          <button type="button" class="button" onClick={() => direct.pause(id)}>
            Pause
          </button>
        )}
        {status === "paused" && (
          <button type="button" class="button primary" onClick={() => direct.resume(id)}>
            Resume
          </button>
        )}
        {directActive(transfer) && !asksMe && status !== "saving" && (
          <ConfirmButton
            label="Cancel"
            question={sending ? "Stop sending?" : "Stop receiving?"}
            explanation={sending ? undefined : whatCancelDeletes(transfer)}
            prominent={isMaybeUnneeded(transfer)}
            onConfirm={() => direct.cancel(id)}
          />
        )}
        {isMaybeUnneeded(transfer) && onConnectAgain && (
          <button type="button" class="button quiet" onClick={onConnectAgain}>
            Connect again
          </button>
        )}
        {canDownloadAgain && (
          <button type="button" class="button" onClick={() => direct.downloadAgain(id)}>
            Download again
          </button>
        )}
        {isUnfinished && (
          <ConfirmButton
            label={`Delete what arrived (${formatSize(transfer.held)})`}
            question={`Delete ${formatSize(transfer.held)}?`}
            prominent={transfer.lacksSpace}
            onConfirm={() => direct.dismiss(id)}
          />
        )}
        {(transfer.unsent || isAskedLong) && onSendAgain && (
          <button
            type="button"
            class={transfer.unsent ? "button primary" : "button"}
            onClick={() => onSendAgain(transfer, here?.id)}
          >
            {here ? `Send to ${shownName(here)}` : "Connect again"}
          </button>
        )}
        {!directActive(transfer) && !isUnfinished && (
          <button type="button" class="button quiet" onClick={() => direct.dismiss(id)}>
            Remove from list
          </button>
        )}
      </div>
    </TransferCard>
  );
}
