/** Small pieces shared by several screens. */
import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef, useState } from "preact/hooks";
import { closeOnBack } from "./back-button";
import type { OutgoingFile } from "./direct";
import { isBrowserError, isError } from "./direct/errors";
import { canChooseFolder, filesFromInput } from "./files";
import { Icon } from "./icons";
import { beginChoosing, endChoosing } from "./interrupted-choice";
import { useSettling } from "./settling";

export function errorText(error: unknown): string {
  if (isBrowserError(error)) return "The browser could not do this. Try again.";
  return isError(error) ? error.message : "Something went wrong.";
}

/** `copied` says whether it worked. A page on plain http has no clipboard. */
export function useCopy(text: string) {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied("Copied.");
    } catch {
      setCopied("This browser didn’t copy it. Select the text and copy it yourself.");
    }
  };
  return { copy, copied };
}

export function Dialog(props: {
  title: string;
  /** Its top edge stays when what is in it grows, and so does everything that was there. */
  isPinned?: boolean;
  onClose: () => void;
  children: ComponentChildren;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    dialog.current?.showModal();
    return closeOnBack(() => dialog.current?.close());
  }, []);
  return (
    <dialog
      ref={dialog}
      class={props.isPinned ? "dialog pinned" : "dialog"}
      aria-labelledby={titleId}
      onClose={props.onClose}
    >
      <header class="dialog-header">
        <h2 id={titleId}>{props.title}</h2>
        <button
          type="button"
          class="icon-button"
          aria-label="Close"
          onClick={() => dialog.current?.close()}
        >
          <Icon name="close" />
        </button>
      </header>
      {props.children}
    </dialog>
  );
}

/** The title of a step in a window. The keyboard starts here, because the step before is gone. */
export function StepTitle({ children, id }: { children: ComponentChildren; id?: string }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <h3 class="step" id={id} ref={title} tabIndex={-1} autofocus>
      {children}
    </h3>
  );
}

/** Keeps the inputs out of the way and starts the choice from a real button. */
export function ChooseButton(props: {
  folder?: boolean;
  label: string;
  class?: string;
  disabled?: boolean;
  /** The id of the text that says who gets the files. */
  describedBy?: string;
  /** The key of the device that the page names as the one that gets the files. */
  to?: string;
  /** `to` is the one named when the browser's own window opened. Another may be named by now. */
  onChoose: (files: OutgoingFile[], to?: string) => void;
  onProblem: (message: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const namedThen = useRef<string | undefined>(undefined);
  if (props.folder && !canChooseFolder()) {
    return <p class="note">This browser can’t send whole folders. Choose files instead.</p>;
  }
  const chosen = () => {
    endChoosing();
    if (!input.current) return;
    const files = filesFromInput(input.current);
    // Choosing the same files again must count as a new choice.
    input.current.value = "";
    if (files.length === 0) return props.onProblem("There are no files in that folder.");
    if (props.folder && !files.some(({ path }) => path.includes("/"))) {
      return props.onProblem("This browser can’t send whole folders. Choose files instead.");
    }
    props.onChoose(files, namedThen.current);
  };
  return (
    <>
      <button
        type="button"
        class={props.class ?? "button"}
        disabled={props.disabled}
        aria-describedby={props.describedBy}
        onClick={() => {
          namedThen.current = props.to;
          beginChoosing(props.folder ?? false);
          input.current?.click();
        }}
      >
        <Icon name={props.folder ? "folder" : "file"} />
        {props.label}
      </button>
      <input
        ref={input}
        type="file"
        hidden
        multiple
        {...(props.folder && { webkitdirectory: true })}
        onChange={chosen}
        onCancel={endChoosing}
      />
    </>
  );
}

const CONFIRM_MS = 5000;
/** With an explanation to read. */
const EXPLAINED_CONFIRM_MS = 15_000;

const scrollIntoView = (element: Element | null) => element?.scrollIntoView({ block: "nearest" });

/** Asks once more, in place, before something that cannot be undone. */
export function ConfirmButton(props: {
  label: string;
  question: string;
  /** What it does to files. Shown with the question. */
  explanation?: string;
  /** It is what the person most likely needs now. */
  prominent?: boolean;
  onConfirm: () => void;
}) {
  const { explanation } = props;
  const explanationId = useId();
  const [asking, setAsking] = useState(false);
  const settling = useSettling(asking);
  useEffect(() => {
    if (!asking) return;
    const timer = setTimeout(
      () => setAsking(false),
      explanation ? EXPLAINED_CONFIRM_MS : CONFIRM_MS,
    );
    return () => clearTimeout(timer);
  }, [asking]);
  return (
    <span class={`confirm ${settling}`}>
      <button
        type="button"
        class={asking ? "button danger" : props.prominent ? "button" : "button quiet"}
        aria-describedby={asking && explanation ? explanationId : undefined}
        onClick={() => {
          setAsking(!asking);
          if (asking) props.onConfirm();
        }}
      >
        {asking ? props.question : props.label}
      </button>
      {asking && (
        <button type="button" class="button" onClick={() => setAsking(false)}>
          No
        </button>
      )}
      {asking && explanation && (
        <small class="hint" id={explanationId} role="status" ref={scrollIntoView}>
          {explanation}
        </small>
      )}
    </span>
  );
}

/** One text field with its button. Says what went wrong or that it worked. */
export function FieldForm(props: {
  label: string;
  hint?: string;
  value?: string;
  action: string;
  done?: string;
  /** For a code of digits. */
  numeric?: boolean;
  /** For a PIN: phones must not change what is typed. */
  exact?: boolean;
  maxLength: number;
  onSubmit: (value: string) => Promise<void> | void;
}) {
  const [value, setValue] = useState(props.value ?? "");
  const [result, setResult] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const submit = async (event: Event) => {
    event.preventDefault();
    setBusy(true);
    setResult(null);
    try {
      await props.onSubmit(value.trim());
      if (props.done) setResult({ text: props.done, error: false });
    } catch (error) {
      setResult({ text: errorText(error), error: true });
    }
    setBusy(false);
  };
  return (
    <form class="field" onSubmit={submit}>
      <label for={id}>{props.label}</label>
      {props.hint && (
        <p class="hint" id={`${id}-hint`}>
          {props.hint}
        </p>
      )}
      <div class="field-row">
        <input
          id={id}
          value={value}
          required
          maxLength={props.maxLength}
          autocomplete="off"
          autocapitalize={props.exact ? "off" : undefined}
          // In lower case it would be set as a property, where the text "off" means on.
          autoCorrect={props.exact ? "off" : undefined}
          spellcheck={props.exact ? false : undefined}
          inputMode={props.numeric ? "numeric" : undefined}
          aria-describedby={props.hint && `${id}-hint`}
          onInput={(event) => {
            setValue(event.currentTarget.value);
            setResult(null);
          }}
        />
        <button type="submit" class="button" disabled={busy || value.trim() === ""}>
          {props.action}
        </button>
      </div>
      <p class={result?.error ? "result error" : "result"} role="status">
        {result?.text}
      </p>
    </form>
  );
}
