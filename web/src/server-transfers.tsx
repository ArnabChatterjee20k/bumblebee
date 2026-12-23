import { useEffect, useState } from "preact/hooks";
import {
  deleteTransfer,
  fileUrl,
  getFiles,
  type Recipient,
  type ServerState,
  type StoredFile,
  type Transfer,
  zipUrl,
} from "./api";
import type { OutgoingFile } from "./direct";
import { formatFiles, formatSize } from "./format";
import { Icon } from "./icons";
import type { Session } from "./session";
import { TransferCard } from "./transfer-card";
import { ChooseButton, ConfirmButton, errorText } from "./ui";
import type { Upload } from "./upload";

function recipientName(recipient: Recipient, state: ServerState): string {
  if (recipient.kind === "computer") return state.computer;
  if (recipient.kind === "everyone") return "everyone";
  return state.devices.find(({ id }) => id === recipient.id)?.name ?? "a removed device";
}

const senderName = ({ sender }: Transfer, state: ServerState) =>
  sender === null
    ? state.computer
    : (state.devices.find(({ id }) => id === sender)?.name ?? "a removed device");

function sentText(recipient: Recipient, state: ServerState, saveDir: string | null): string {
  if (recipient.kind === "computer") {
    return saveDir ? `Saved in ${saveDir} on ${state.computer}` : `Saved on ${state.computer}`;
  }
  if (recipient.kind === "everyone") return "Sent. Every connected device can download it now.";
  return `Sent. ${recipientName(recipient, state)} can download it now, or later.`;
}

/** What each upload status means in words, without numbers so it can be read aloud. */
export function uploadStatus(upload: Upload, state: ServerState, saveDir: string | null): string {
  switch (upload.status) {
    case "preparing":
      return "Getting ready…";
    case "sending":
      return "Sending. Keep this page open.";
    case "waiting":
      return `${upload.message} Sending goes on by itself.`;
    case "paused":
      return "Paused";
    case "done":
      return sentText(upload.recipient, state, saveDir);
    case "cancelled":
      return upload.message ?? "Cancelled";
    case "failed":
      return upload.message ?? "Something went wrong.";
  }
}

export function UploadCard(props: {
  upload: Upload;
  session: Session;
  state: ServerState;
  saveDir: string | null;
}) {
  const { upload, session, state } = props;
  const { status, transfer } = upload;
  const [problem, setProblem] = useState<string | null>(null);
  const remove = async () => {
    session.dismiss(upload);
    await upload.cancel().catch(() => {});
    await session.refresh();
  };
  const ended = status === "done" || status === "cancelled";
  const files = upload.files;
  return (
    <TransferCard
      label={transfer?.label ?? files[0]?.path.split("/")[0] ?? ""}
      who={`To ${recipientName(upload.recipient, state)}`}
      files={files.length}
      size={upload.size}
      reveal
      status={problem ?? uploadStatus(upload, state, props.saveDir)}
      problem={problem !== null || status === "failed" || status === "waiting"}
      progress={
        ended
          ? null
          : {
              done: upload.transferred,
              size: upload.size,
              speed: upload.speed,
              moving: status === "sending",
            }
      }
    >
      <div class="actions">
        {(status === "preparing" || status === "sending") && (
          <button type="button" class="button" onClick={() => upload.pause()}>
            Pause
          </button>
        )}
        {status === "paused" && (
          <button type="button" class="button primary" onClick={() => upload.start()}>
            Resume
          </button>
        )}
        {(status === "waiting" || status === "failed") && (
          <button type="button" class="button" onClick={() => upload.start()}>
            Try again
          </button>
        )}
        {status === "done" && transfer && (
          <SentRemoveButton transfer={transfer} session={session} onProblem={setProblem} />
        )}
        {status === "cancelled" && (
          <button type="button" class="button quiet" onClick={() => session.dismiss(upload)}>
            Remove
          </button>
        )}
        {!ended && <ConfirmButton label="Cancel" question="Stop sending?" onConfirm={remove} />}
      </div>
    </TransferCard>
  );
}

interface CardProps {
  transfer: Transfer;
  session: Session;
  state: ServerState;
  saveDir: string | null;
}

/** A transfer this page is not sending itself. */
export function ServerTransferCard(props: CardProps) {
  const { transfer, state } = props;
  if (transfer.sender === state.me.id) {
    return transfer.complete ? <SentCard {...props} /> : <UnfinishedCard {...props} />;
  }
  return <ReceivedCard {...props} />;
}

function SentCard({ transfer, session, state, saveDir }: CardProps) {
  const [problem, setProblem] = useState<string | null>(null);
  return (
    <TransferCard
      label={transfer.label}
      who={`To ${recipientName(transfer.recipient, state)}`}
      files={transfer.files}
      size={transfer.size}
      status={problem ?? sentText(transfer.recipient, state, saveDir)}
      problem={problem !== null}
      progress={null}
    >
      <div class="actions">
        <SentRemoveButton transfer={transfer} session={session} onProblem={setProblem} />
      </div>
    </TransferCard>
  );
}

/** Files saved on the computer stay there; files for a device are gone once removed. */
function SentRemoveButton(props: {
  transfer: Transfer;
  session: Session;
  onProblem: (message: string) => void;
}) {
  const { transfer, session, onProblem } = props;
  const remove = () =>
    deleteTransfer(transfer.id)
      .then(() => session.refresh())
      .catch((error) => onProblem(errorText(error)));
  if (transfer.recipient.kind === "computer") {
    return (
      <button type="button" class="button quiet" onClick={remove}>
        Remove from list
      </button>
    );
  }
  return <ConfirmButton label="Remove" question="Delete for everyone?" onConfirm={remove} />;
}

/** The page was closed or reloaded while sending, so the browser no longer has the files. */
function UnfinishedCard({ transfer, session, state }: CardProps) {
  const [stored, setStored] = useState<StoredFile[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    getFiles(transfer.id)
      .then(setStored)
      .catch((error) => setProblem(errorText(error)));
  }, [transfer.id]);
  const isFolder = stored?.some(({ path }) => path.includes("/")) ?? false;

  const continueWith = async (files: OutgoingFile[]) => {
    if (!stored || !sameFiles(files, stored)) {
      return setProblem(`Those are different files. Choose “${transfer.label}” again.`);
    }
    session.send(transfer.recipient, files, transfer.id);
  };
  const cancel = () =>
    deleteTransfer(transfer.id)
      .then(() => session.refresh())
      .catch((error) => setProblem(errorText(error)));
  return (
    <TransferCard
      label={transfer.label}
      who={`To ${recipientName(transfer.recipient, state)}`}
      files={transfer.files}
      size={transfer.size}
      status={
        problem ??
        `Not finished. Choose the same ${isFolder ? "folder" : "files"} again to continue.`
      }
      problem={problem !== null}
      progress={{ done: transfer.received, size: transfer.size, speed: 0, moving: false }}
    >
      <div class="actions">
        <ChooseButton
          key={isFolder ? "folder" : "files"}
          folder={isFolder}
          class="button primary"
          label={isFolder ? "Choose the same folder" : "Choose the same files"}
          disabled={!stored}
          onChoose={continueWith}
          onProblem={setProblem}
        />
        <ConfirmButton label="Cancel" question="Stop sending?" onConfirm={cancel} />
      </div>
    </TransferCard>
  );
}

/** The computer may have replaced characters it can’t use in names, so sizes decide. */
export function sameFiles(chosen: OutgoingFile[], stored: StoredFile[]): boolean {
  return (
    chosen.length === stored.length &&
    stored.every(({ index, size }) => chosen[index]?.file.size === size)
  );
}

function ReceivedCard({ transfer, session, state, saveDir }: CardProps) {
  const [problem, setProblem] = useState<string | null>(null);
  const { me } = state;
  const forComputer = transfer.recipient.kind === "computer";
  const mayRemove =
    me.owner || (transfer.recipient.kind === "device" && transfer.recipient.id === me.id);
  const remove = () =>
    deleteTransfer(transfer.id)
      .then(() => session.refresh())
      .catch((error) => setProblem(errorText(error)));
  const status = () => {
    if (!transfer.complete) return "On its way…";
    if (forComputer) return sentText(transfer.recipient, state, saveDir);
    return "Ready to download";
  };
  return (
    <TransferCard
      label={transfer.label}
      who={`From ${senderName(transfer, state)}`}
      files={transfer.files}
      size={transfer.size}
      status={problem ?? status()}
      problem={problem !== null}
      progress={
        transfer.complete
          ? null
          : { done: transfer.received, size: transfer.size, speed: 0, moving: true }
      }
    >
      <div class="actions">
        {transfer.complete && !forComputer && (
          <a
            class="button primary"
            href={transfer.files === 1 ? fileUrl(transfer.id, 0) : zipUrl(transfer.id)}
            download
          >
            <Icon name="down" />
            {transfer.files === 1 ? "Download" : "Download all (.zip)"}
          </a>
        )}
        {mayRemove && forComputer && (
          <button type="button" class="button quiet" onClick={remove}>
            Remove from list
          </button>
        )}
        {mayRemove && !forComputer && (
          <ConfirmButton label="Remove" question="Delete these files?" onConfirm={remove} />
        )}
      </div>
      {!forComputer && transfer.files > 1 && <FileList transfer={transfer} />}
    </TransferCard>
  );
}

const PAGE = 100;

function FileList({ transfer }: { transfer: Transfer }) {
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState<StoredFile[] | null>(null);
  const [shown, setShown] = useState(PAGE);
  const [problem, setProblem] = useState<string | null>(null);
  // Files become ready one by one while the transfer is on its way.
  useEffect(() => {
    if (!open) return;
    getFiles(transfer.id)
      .then(setFiles)
      .catch((error) => setProblem(errorText(error)));
  }, [open, transfer.id, transfer.complete]);
  return (
    <details class="files" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Show {formatFiles(transfer.files)}</summary>
      {problem && <p class="error">{problem}</p>}
      <ul>
        {files?.slice(0, shown).map(({ index, path, size, complete }) => (
          <li key={index}>
            <span class="file-path">
              {path.slice(path.lastIndexOf("/") + 1)}
              {path.includes("/") && <small>{path.slice(0, path.lastIndexOf("/"))}</small>}
            </span>
            <span class="file-size">{formatSize(size)}</span>
            {complete && (
              <a
                class="icon-button"
                href={fileUrl(transfer.id, index)}
                download
                aria-label={`Download ${path}`}
              >
                <Icon name="down" />
              </a>
            )}
          </li>
        ))}
      </ul>
      {files && files.length > shown && (
        <button type="button" class="button quiet" onClick={() => setShown(shown + PAGE)}>
          Show more ({(files.length - shown).toLocaleString()} left)
        </button>
      )}
    </details>
  );
}
