import { useEffect, useRef, useState } from "preact/hooks";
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
import { afterDownload, keepHint, rightAnswer } from "./device-name";
import type { OutgoingFile } from "./direct";
import { downloadedText } from "./downloaded-by";
import { howChosen } from "./files";
import { formatFiles, formatSize } from "./format";
import { type Gone, goneText } from "./gone";
import { Icon } from "./icons";
import type { Session } from "./session";
import { useSettling } from "./settling";
import { stayHint } from "./standstill";
import { TransferCard } from "./transfer-card";
import { ChooseButton, ConfirmButton, errorText } from "./ui";
import { latest, RemoveFromList, UnsavedFiles, unsavedText } from "./unsaved-files";
import type { Upload } from "./upload";

function recipientName(recipient: Recipient, state: ServerState): string {
  if (recipient.kind === "computer") return state.computer;
  if (recipient.kind === "everyone") return "everyone";
  return state.devices.find(({ id }) => id === recipient.id)?.name ?? "a removed device";
}

export const senderName = ({ sender }: Transfer, state: ServerState) =>
  sender === null
    ? state.computer
    : (state.devices.find(({ id }) => id === sender)?.name ?? "a removed device");

/** Where files are that were sent, and under which name when it is not the one they had. */
function sentText(
  recipient: Recipient,
  transfer: Transfer | null,
  state: ServerState,
  saveDir: string | null,
): string {
  if (recipient.kind === "computer") {
    const savedAs = transfer?.savedAs;
    const name = savedAs && savedAs !== transfer.label ? ` as “${savedAs}”` : "";
    // Only the owner of the computer is told the whole path.
    return saveDir
      ? `Saved${name} in ${saveDir} on ${state.computer}`
      : `Saved on ${state.computer}${name}, in the folder “${state.saveFolder}”`;
  }
  if (recipient.kind === "everyone") {
    return "Sent. Every device can download it, also ones that connect later, until you remove it.";
  }
  return `Sent. ${recipientName(recipient, state)} can download it now, or later.`;
}

/** What each upload status means in words, without numbers so it can be read aloud. */
export function uploadStatus(upload: Upload, state: ServerState, saveDir: string | null): string {
  switch (upload.status) {
    case "preparing":
      return "Getting ready…";
    case "sending":
      return `Sending. ${stayHint()}`;
    case "waiting":
      return `${upload.message} Sending goes on by itself.`;
    case "paused":
      return "Paused";
    case "done": {
      const transfer = upload.transfer && latest(upload.transfer, state);
      return (
        (transfer && (unsavedText(transfer, state, saveDir) ?? downloadedText(transfer, state))) ??
        sentText(upload.recipient, transfer, state, saveDir)
      );
    }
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
  const { status } = upload;
  const settling = useSettling(status);
  const transfer = upload.transfer && latest(upload.transfer, state);
  const unsaved = status === "done" && transfer !== null && transfer.problems > 0;
  const [problem, setProblem] = useState<string | null>(null);
  const remove = async () => {
    await upload.cancel().catch(() => {});
    // Only now, or the computer still lists it and it would come back for a moment.
    await session.refresh();
    session.dismiss(upload);
  };
  const ended = status === "done" || status === "cancelled";
  const files = upload.files;
  return (
    <TransferCard
      label={upload.label}
      who={`To ${recipientName(upload.recipient, state)}`}
      files={files.length}
      size={upload.size}
      reveal
      status={problem ?? uploadStatus(upload, state, props.saveDir)}
      problem={problem !== null || unsaved || status === "failed" || status === "waiting"}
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
      {unsaved && <UnsavedFiles transfer={transfer} session={session} />}
      <div class={`actions ${settling}`}>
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
          <SentRemoveButton
            transfer={transfer}
            session={session}
            state={state}
            onProblem={setProblem}
          />
        )}
        {status === "cancelled" && (
          <button type="button" class="button quiet" onClick={() => session.dismiss(upload)}>
            Remove from list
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
  /** The person already downloaded these files with this browser. */
  downloaded: boolean;
  onDownload: () => void;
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
  const unsaved = unsavedText(transfer, state, saveDir);
  return (
    <TransferCard
      label={transfer.label}
      who={`To ${recipientName(transfer.recipient, state)}`}
      files={transfer.files}
      size={transfer.size}
      status={
        problem ??
        unsaved ??
        downloadedText(transfer, state) ??
        sentText(transfer.recipient, transfer, state, saveDir)
      }
      problem={(problem ?? unsaved) !== null}
      progress={null}
    >
      <UnsavedFiles transfer={transfer} session={session} />
      <div class="actions">
        <SentRemoveButton
          transfer={transfer}
          session={session}
          state={state}
          onProblem={setProblem}
        />
      </div>
    </TransferCard>
  );
}

/** Files saved on the computer stay there; files for a device are gone once removed. */
function SentRemoveButton(props: {
  transfer: Transfer;
  session: Session;
  state: ServerState;
  onProblem: (message: string) => void;
}) {
  const { transfer, session, state, onProblem } = props;
  const remove = () =>
    deleteTransfer(transfer.id)
      .then(() => session.refresh())
      .catch((error) => onProblem(errorText(error)));
  if (transfer.recipient.kind === "computer") {
    return <RemoveFromList transfer={transfer} onRemove={remove} />;
  }
  return <ConfirmButton {...aboutRemoving(transfer, state)} onConfirm={remove} />;
}

/** Says what removing files for other devices deletes, and what it leaves alone. */
export function aboutRemoving({ sender }: Transfer, { me, computer }: ServerState) {
  if (sender === null) {
    return {
      label: "Stop offering",
      question: "Stop offering?",
      explanation: `Nothing is deleted. The files stay on ${computer}.`,
    };
  }
  const stays = sender === me.id ? "The files on this device stay." : "What was downloaded stays.";
  return {
    label: "Remove",
    question: sender === me.id ? "Delete for everyone?" : "Delete these files?",
    explanation: `Deletes the copy on ${computer}. ${stays}`,
  };
}

/** The page was closed or reloaded while sending, so the browser no longer has the files. */
function UnfinishedCard({ transfer, session, state }: CardProps) {
  const [stored, setStored] = useState<StoredFile[] | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [changed, setChanged] = useState<OutgoingFile[] | null>(null);
  // After a failure it asks again with each new state from the computer.
  useEffect(() => {
    if (stored) return;
    let isNewest = true;
    getFiles(transfer.id).then(
      (files) => {
        setStored(files);
        setFailed(false);
        setProblem(null);
      },
      (error) => {
        // The newer one says how it is now.
        if (!isNewest) return;
        setFailed(true);
        setProblem(errorText(error));
      },
    );
    return () => {
      isNewest = false;
    };
  }, [transfer.id, failed && state]);
  const chosenAs = howChosen(stored ?? []);
  const isFolder = chosenAs === "folder";
  const recipient = recipientName(transfer.recipient, state);
  const otherTab = session.otherTabSending(transfer.id);

  const continueWith = async (files: OutgoingFile[]) => {
    setChanged(null);
    setProblem(null);
    if (!stored || !sameFiles(files, stored)) {
      if (stored && sameNames(files, stored)) return setChanged(files);
      return setProblem(`Those are different files. Choose “${transfer.label}” again.`);
    }
    session.send(transfer.recipient, files, transfer.id);
  };
  const cancel = () =>
    deleteTransfer(transfer.id)
      .then(() => session.refresh())
      .catch((error) => setProblem(errorText(error)));
  const status = () => {
    if (otherTab?.paused) return "Paused in another tab of this browser. Resume it there.";
    if (otherTab) return "Another tab of this browser is sending this. Keep that tab open.";
    if (changed) {
      return `“${transfer.label}” has changed since. What was sent before can’t be used. Send it as new?`;
    }
    if (problem) return problem;
    if (chosenAs === "mixed") {
      return `Not finished. To continue, drop the same files and folders on this page again, then choose ${recipient}.`;
    }
    return `Not finished. Choose the same ${isFolder ? "folder" : "files"} again to continue.`;
  };
  return (
    <TransferCard
      label={transfer.label}
      who={`To ${recipientName(transfer.recipient, state)}`}
      files={transfer.files}
      size={transfer.size}
      status={status()}
      problem={problem !== null && !otherTab}
      progress={{
        done: transfer.received,
        size: transfer.size,
        speed: 0,
        moving: otherTab?.paused === false,
      }}
    >
      <div class="actions">
        {changed && !otherTab && (
          <button
            type="button"
            class="button primary"
            onClick={() => session.send(transfer.recipient, changed, transfer.id)}
          >
            Send as new
          </button>
        )}
        {chosenAs !== "mixed" && !changed && !otherTab && (
          <ChooseButton
            key={chosenAs}
            folder={isFolder}
            class="button primary"
            label={isFolder ? "Choose the same folder" : "Choose the same files"}
            disabled={!stored}
            onChoose={continueWith}
            onProblem={setProblem}
          />
        )}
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

/** The computer writes these in names as "_". */
const WRITTEN_AS_UNDERSCORE = /[\p{Cc}\\<>:"|?*]/gu;

/** The person chose what was asked for, even if it changed since: the same files, or the folder. */
export function sameNames(chosen: OutgoingFile[], stored: StoredFile[]): boolean {
  const names = (files: { path: string }[]) => {
    const isFolder = howChosen(files) === "folder";
    const all = files.map(({ path }) => (isFolder ? path.split("/")[0] : path) ?? "");
    const written = all.map((name) => name.replace(WRITTEN_AS_UNDERSCORE, "_"));
    return [...new Set(written)].sort().join("/");
  };
  return names(chosen) === names(stored);
}

const isSending = ({ sending, complete }: Transfer) => !complete && sending !== false;

/** What people see of a file that someone else is sending. */
export function arrivingStatus(transfer: Transfer, state: ServerState): string {
  const sender = state.devices.find(({ id }) => id === transfer.sender);
  // When all of it is here, the computer is putting it together.
  if (!sender || isSending(transfer) || transfer.received === transfer.size) return "On its way…";
  const { id, name, online } = sender;
  if (!online)
    return `${name} is not here right now. It can go on where it stopped when it’s back.`;
  // Browsers only send a few parts at once, so the next transfer may wait for a long time.
  if (state.transfers.some((other) => other.sender === id && isSending(other))) {
    return `Waiting. ${name} is sending something else right now. If this doesn’t go on after that, continue it there.`;
  }
  return `Paused. To go on, continue it on ${name}.`;
}

/** Taps on a link must reach the browser before the link moves elsewhere on the page. */
const afterTap = (act: () => void) => () => void setTimeout(act);

function DownloadLink(props: { transfer: Transfer; again?: boolean; onDownload: () => void }) {
  const { id, files } = props.transfer;
  const label = files === 1 ? "Download" : "Download all (.zip)";
  return (
    <a
      class={props.again ? "button" : "button primary"}
      href={files === 1 ? fileUrl(id, 0) : zipUrl(id)}
      download
      onClick={afterTap(props.onDownload)}
    >
      <Icon name="down" />
      {props.again ? "Download again" : label}
    </a>
  );
}

/** Files from someone else, ready for this device. */
export function ReadyCard(props: {
  transfer: Transfer;
  state: ServerState;
  onDownload: () => void;
  onLater: () => void;
}) {
  const { transfer } = props;
  return (
    <TransferCard
      intro={`${senderName(transfer, props.state)} sent you`}
      label={transfer.label}
      files={transfer.files}
      size={transfer.size}
      status={keepHint(transfer)}
      progress={null}
    >
      <div class="actions">
        <DownloadLink transfer={transfer} onDownload={props.onDownload} />
        <button type="button" class="button" onClick={props.onLater}>
          Not now
        </button>
      </div>
      {transfer.files > 1 && <FileList transfer={transfer} />}
    </TransferCard>
  );
}

function ReceivedCard({ transfer, session, state, saveDir, downloaded, onDownload }: CardProps) {
  const [problem, setProblem] = useState<string | null>(null);
  const { me } = state;
  const forComputer = transfer.recipient.kind === "computer";
  const mayRemove =
    me.owner || (transfer.recipient.kind === "device" && transfer.recipient.id === me.id);
  const remove = () =>
    session.removeReceived(transfer.id).catch((error) => setProblem(errorText(error)));
  const unsaved = unsavedText(transfer, state, saveDir);
  const status = () => {
    if (!transfer.complete) return arrivingStatus(transfer, state);
    if (unsaved) return unsaved;
    if (forComputer) return sentText(transfer.recipient, transfer, state, saveDir);
    if (!downloaded) return "Ready to download";
    return afterDownload(transfer);
  };
  return (
    <TransferCard
      label={transfer.label}
      who={`From ${senderName(transfer, state)}`}
      files={transfer.files}
      size={transfer.size}
      status={problem ?? status()}
      problem={problem !== null || (transfer.complete && unsaved !== null)}
      progress={
        transfer.complete
          ? null
          : { done: transfer.received, size: transfer.size, speed: 0, moving: isSending(transfer) }
      }
    >
      {transfer.complete && <UnsavedFiles transfer={transfer} session={session} />}
      <div class="actions">
        {transfer.complete && !forComputer && (
          <DownloadLink transfer={transfer} again={downloaded} onDownload={onDownload} />
        )}
        {mayRemove && !transfer.complete && (
          <ConfirmButton label="Cancel" question="Stop receiving?" onConfirm={remove} />
        )}
        {mayRemove && transfer.complete && forComputer && (
          <RemoveFromList transfer={transfer} onRemove={remove} />
        )}
        {mayRemove && transfer.complete && !forComputer && (
          <ConfirmButton {...aboutRemoving(transfer, state)} onConfirm={remove} />
        )}
      </div>
      {!forComputer && transfer.files > 1 && <FileList transfer={transfer} />}
    </TransferCard>
  );
}

export function GoneCard(props: {
  gone: Gone;
  computer: string;
  saveDir: string | null;
  onRemove: () => void;
}) {
  const { transfer, sender } = props.gone;
  return (
    <TransferCard
      label={transfer.label}
      who={`From ${sender}`}
      files={transfer.files}
      size={transfer.size}
      status={goneText(props.gone, props.computer, props.saveDir)}
      progress={null}
    >
      <div class="actions">
        <button type="button" class="button quiet" onClick={props.onRemove}>
          Remove from list
        </button>
      </div>
    </TransferCard>
  );
}

const PAGE = 100;
const LIST_REFRESH_MS = 5000;

function FileList({ transfer }: { transfer: Transfer }) {
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState<StoredFile[] | null>(null);
  const [shown, setShown] = useState(PAGE);
  const [problem, setProblem] = useState<string | null>(null);
  const latest = useRef(transfer.received);
  latest.current = transfer.received;
  const [received, setReceived] = useState(transfer.received);
  useEffect(() => {
    if (!open || transfer.complete) return;
    // Not with every new state, because the list may have thousands of files.
    const timer = setInterval(() => setReceived(latest.current), LIST_REFRESH_MS);
    return () => clearInterval(timer);
  }, [open, transfer.complete]);
  const asked = useRef(0);
  const answered = useRef(0);
  // Files become ready one by one while the transfer is on its way.
  useEffect(() => {
    if (!open) return;
    const request = ++asked.current;
    getFiles(transfer.id).then(
      (list) => {
        if (request < answered.current) return;
        answered.current = request;
        setFiles(list);
        setProblem(null);
      },
      (error) => setProblem(errorText(error)),
    );
  }, [open, transfer.id, received, transfer.complete]);
  const answer = files && rightAnswer(files.map(({ path }) => path));
  return (
    <details class="files" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Show {formatFiles(transfer.files)}</summary>
      {problem && <p class="error">{problem}</p>}
      {answer && <p>If the browser asks about one of these files, choose {answer}.</p>}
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
