import { useEffect, useState } from "preact/hooks";
import { getFiles, getTransfer, type ServerState, type StoredFile, type Transfer } from "./api";
import { formatFiles } from "./format";
import type { Session } from "./session";
import { ConfirmButton, errorText } from "./ui";

const PAGE = 100;
/** A longer list is folded. */
const FEW = 5;

/**
 * What the computer says about it now, for a page that finished sending a while ago. Just after the
 * end, the list is still from before and knows less than the page.
 */
export const latest = (transfer: Transfer, state: ServerState): Transfer =>
  state.transfers.find(({ id, complete }) => complete && id === transfer.id) ?? transfer;

/** What to say instead of "Saved" when files are missing in the save folder. Null when none are. */
export function unsavedText(
  { sender, files, problems }: Transfer,
  state: ServerState,
  saveDir: string | null,
): string | null {
  if (!problems) return null;
  const which =
    files === 1
      ? "This file"
      : problems === files
        ? `None of the ${formatFiles(files)}`
        : `${problems.toLocaleString()} of ${formatFiles(files)}`;
  const place = saveDir ? `in ${saveDir} on ${state.computer}` : `on ${state.computer}`;
  const could = problems === files && files > 1 ? "could" : "could not";
  const text = `${which} ${could} be saved ${place}.`;
  return sender === state.me.id ? `${text} Keep your copy.` : text;
}

/** Which files are missing and why, and a way to try again. */
export function UnsavedFiles(props: { transfer: Transfer; session: Session }) {
  const { transfer, session } = props;
  const { id, problems } = transfer;
  const [files, setFiles] = useState<StoredFile[] | null>(null);
  const [shown, setShown] = useState(PAGE);
  const [note, setNote] = useState<string | null>(null);
  const [trying, setTrying] = useState(false);
  useEffect(() => {
    if (!problems) return;
    getFiles(id).then(
      (all) => setFiles(all.filter(({ problem }) => problem)),
      (error) => setNote(errorText(error)),
    );
  }, [id, problems]);
  if (!problems) return null;
  const tryAgain = async () => {
    setTrying(true);
    try {
      const { transfer } = await getTransfer(id);
      await session.refresh();
      setNote(transfer.problems ? "Tried again just now. It still doesn’t work." : null);
    } catch (error) {
      setNote(errorText(error));
    }
    setTrying(false);
  };
  return (
    <>
      <details class="files" open={problems <= FEW}>
        <summary>{problems === 1 ? "Which file and why" : "Which files and why"}</summary>
        <ul>
          {files?.slice(0, shown).map(({ index, path, problem }) => (
            <li key={index}>
              <span class="file-path">
                {path}
                <small>{problem}</small>
              </span>
            </li>
          ))}
        </ul>
        {files && files.length > shown && (
          <button type="button" class="button quiet" onClick={() => setShown(shown + PAGE)}>
            Show more ({(files.length - shown).toLocaleString()} left)
          </button>
        )}
      </details>
      <p class="hint" role="status">
        {note ?? "The computer keeps trying by itself."}
      </p>
      <div class="actions">
        <button type="button" class="button" disabled={trying} onClick={tryAgain}>
          Try again
        </button>
      </div>
    </>
  );
}

/** Takes a transfer to the computer off the list. What could not be saved is then gone. */
export function RemoveFromList(props: { transfer: Transfer; onRemove: () => void }) {
  const { transfer, onRemove } = props;
  if (transfer.problems) {
    const question = transfer.problems === 1 ? "Delete the unsaved file?" : "Delete unsaved files?";
    return <ConfirmButton label="Remove from list" question={question} onConfirm={onRemove} />;
  }
  return (
    <button type="button" class="button quiet" onClick={onRemove}>
      Remove from list
    </button>
  );
}
