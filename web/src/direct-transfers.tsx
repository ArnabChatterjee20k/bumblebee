import { useState } from "preact/hooks";
import type { Direct, DirectTransfer } from "./direct";
import { TransferCard } from "./transfer-card";
import { ConfirmButton, errorText, FieldForm } from "./ui";

const ENDED = ["done", "declined", "cancelled", "failed"];

export const directActive = ({ status }: DirectTransfer) => !ENDED.includes(status);

export function directStatus({ direction, status, peer, message }: DirectTransfer): string {
  const sending = direction === "send";
  switch (status) {
    case "connecting":
      return `Connecting to ${peer.name}…`;
    case "waiting":
      return sending ? `Waiting for ${peer.name} to accept` : `${peer.name} wants to send you this`;
    case "pinNeeded":
      return sending ? `${peer.name} asks for a PIN` : `Waiting for ${peer.name} to enter your PIN`;
    case "active":
      return `${sending ? "Sending" : "Receiving"}. Keep this page open on both devices.`;
    case "paused":
      return "Paused";
    case "reconnecting":
      return sending
        ? (message ?? "Connection lost. Trying again…")
        : `Connection lost. Trying again… If ${peer.name} closed the page, they can choose the same files again to continue.`;
    case "saving":
      return "Putting the files together…";
    case "done":
      return sending ? `${peer.name} has it` : "Saved on this device";
    case "declined":
      return sending ? `${peer.name} said no` : "Declined";
    case "cancelled":
      return "Cancelled";
    case "failed":
      return message ?? "Something went wrong.";
  }
}

export function DirectCard({ transfer, direct }: { transfer: DirectTransfer; direct: Direct }) {
  const { id, direction, peer, status, checkNumber, numberMissing } = transfer;
  const [problem, setProblem] = useState<string | null>(null);
  const sending = direction === "send";
  const asksMe = !sending && status === "waiting";
  const started = ["active", "paused", "reconnecting", "saving"].includes(status);

  const accept = (folder?: FileSystemDirectoryHandle) =>
    direct.accept(id, folder).then(
      () => setProblem(null),
      (error) => setProblem(errorText(error)),
    );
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
      label={transfer.label}
      who={`${sending ? "To" : "From"} ${peer.name}, directly`}
      files={transfer.files}
      size={transfer.size}
      reveal={sending}
      status={problem ?? directStatus(transfer)}
      problem={problem !== null || status === "failed" || status === "reconnecting"}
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
    >
      {checkNumber && (status === "waiting" || status === "pinNeeded") && (
        <p class="check-number">
          <strong>{checkNumber.replace(/^(\d{3})(\d{3})$/, "$1 $2")}</strong>
          <span>
            {peer.name} should show the same number. If the network or the computer running
            bumblebee is not yours, compare them before{" "}
            {sending ? `${peer.name} accepts` : "you accept"}. If they differ, someone may be in
            between: press {sending ? "Cancel" : "Decline"}.
          </span>
        </p>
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
      <div class="actions">
        {asksMe && (
          <>
            <button type="button" class="button primary" onClick={() => accept()}>
              Accept
            </button>
            <button type="button" class="button" onClick={() => direct.decline(id)}>
              Decline
            </button>
            {window.showDirectoryPicker && (
              <button type="button" class="button" onClick={acceptIntoFolder}>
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
            onConfirm={() => direct.cancel(id)}
          />
        )}
        {!directActive(transfer) && (
          <button type="button" class="button quiet" onClick={() => direct.dismiss(id)}>
            Remove from list
          </button>
        )}
      </div>
    </TransferCard>
  );
}
