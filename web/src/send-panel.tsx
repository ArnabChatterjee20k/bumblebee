import { useEffect, useId, useRef, useState } from "preact/hooks";
import type { OutgoingFile } from "./direct";
import { filesFromDrop } from "./files";
import { Icon } from "./icons";
import type { Target } from "./targets";
import { ChooseButton } from "./ui";

/** The two things people come for. */
export function SendPanel(props: {
  /** Who gets the files, when that is certain before they are chosen. */
  named: Target | undefined;
  onSomeoneElse: () => void;
  /** Said when nobody is named. */
  otherwise: string;
  /** What is in front of the panel: nothing, a window that these files belong to, or another one. */
  behind: "nothing" | "files" | "other";
  /** `to` is the key of the device that was named when the person began to choose. */
  onChoose: (files: OutgoingFile[], to?: string) => void;
  onReceive: () => void;
}) {
  const [problem, setProblem] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const id = useId();
  const { named } = props;
  // Reading a dropped folder takes a while, and the page goes on meanwhile.
  const latest = useRef(props);
  latest.current = props;
  const choose = (files: OutgoingFile[], to?: string) => {
    setProblem(null);
    latest.current.onChoose(files, to);
  };

  useEffect(() => {
    const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") ?? false;
    const over = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      if (props.behind !== "other") return setDragging(true);
      // It is about something else, for example getting files.
      if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
    };
    const leave = (event: DragEvent) => {
      if (!event.relatedTarget) setDragging(false);
    };
    const drop = async (event: DragEvent) => {
      if (!event.dataTransfer || !hasFiles(event)) return;
      event.preventDefault();
      setDragging(false);
      if (props.behind === "other") return;
      // Only who can be seen now. A window in front hides the name.
      const to = props.behind === "nothing" ? named?.key : undefined;
      try {
        const { files, emptyFolders } = await filesFromDrop(event.dataTransfer.items);
        if (files.length === 0) return setProblem("There are no files in there.");
        choose(files, to);
        if (emptyFolders > 0) setProblem("Empty folders were left out.");
      } catch {
        setProblem("Some of these files can’t be read. Try choosing them with the buttons.");
      }
    };
    addEventListener("dragover", over);
    addEventListener("dragleave", leave);
    addEventListener("drop", drop);
    return () => {
      removeEventListener("dragover", over);
      removeEventListener("dragleave", leave);
      removeEventListener("drop", drop);
    };
  });

  return (
    <>
      <section class="send-panel" aria-labelledby={`${id}-title`}>
        <h1 id={`${id}-title`}>Send</h1>
        <div class="recipient" id={`${id}-recipient`} key="recipient">
          {named ? (
            <>
              <span class="untrusted">
                To <strong>{named.name}</strong>
              </span>{" "}
              <button type="button" class="button" onClick={props.onSomeoneElse}>
                Someone else
              </button>
            </>
          ) : (
            props.otherwise
          )}
        </div>
        {/* With a key, or an open choice of files is lost when something above appears. */}
        <div class="choose" key="choose">
          <ChooseButton
            label="Choose files"
            class="button ink"
            describedBy={`${id}-recipient`}
            to={named?.key}
            onChoose={choose}
            onProblem={setProblem}
          />
          <ChooseButton
            folder
            label="Choose folder"
            class="button ink"
            describedBy={`${id}-recipient`}
            to={named?.key}
            onChoose={choose}
            onProblem={setProblem}
          />
        </div>
        <p class="drop-hint">Or drop files and folders anywhere on this page.</p>
        <p class="send-problem" role="alert">
          {problem}
        </p>
      </section>
      <button
        type="button"
        class="receive"
        aria-labelledby={`${id}-receive`}
        aria-describedby={`${id}-receive-about`}
        onClick={props.onReceive}
      >
        <span class="cell">
          <Icon name="down" />
        </span>
        <span>
          <strong id={`${id}-receive`}>Receive</strong>
          <span id={`${id}-receive-about`}>Get files from another device</span>
        </span>
      </button>
      {dragging && (
        <div class="drop-zone" aria-hidden="true">
          <p>Drop to send</p>
        </div>
      )}
    </>
  );
}
