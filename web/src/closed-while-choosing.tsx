import type { OutgoingFile } from "./direct";
import type { InterruptedChoice } from "./interrupted-choice";
import { ChooseButton } from "./ui";

/** Without it the page would look as on the first visit, although the person has just chosen. */
export function ClosedWhileChoosing(
  props: InterruptedChoice & {
    onChoose: (files: OutgoingFile[]) => void;
    onProblem: (message: string) => void;
    onClose: () => void;
  },
) {
  const { folder, names } = props;
  const who = /Android/.test(navigator.userAgent) ? "Android" : "The browser";
  return (
    <section class="notice interrupted" role="alert">
      <p>
        {who} closed this page while you were choosing {folder ? "a folder" : "files"}, probably to
        free memory. What you chose was not sent.
        {names.length > 0 && (
          <>
            {" "}
            The connection to <span class="untrusted">{names.join(", ")}</span> ended too. Choose
            again, then connect with a new code.
          </>
        )}
      </p>
      <p>If it happens again, close other apps first, or choose fewer files at once.</p>
      <div class="actions">
        <ChooseButton
          folder={folder}
          label={folder ? "Choose the folder again" : "Choose the files again"}
          onChoose={props.onChoose}
          onProblem={props.onProblem}
        />
        <button type="button" class="button quiet" onClick={props.onClose}>
          Close
        </button>
      </div>
    </section>
  );
}
