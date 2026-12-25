import type { ComponentChildren } from "preact";
import { useEffect, useId, useState } from "preact/hooks";
import type { OutgoingFile } from "./direct";
import { filesFromDrop } from "./files";
import { Icon } from "./icons";
import { ChooseButton } from "./ui";

/** The two things people come for. */
export function SendPanel(props: {
  /** Who gets the files, when that is certain before they are chosen. */
  to: ComponentChildren;
  /** Before the browser's own window opens. */
  onOpen: () => void;
  onChoose: (files: OutgoingFile[]) => void;
  onReceive: () => void;
}) {
  const [problem, setProblem] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const id = useId();
  const choose = (files: OutgoingFile[]) => {
    setProblem(null);
    props.onChoose(files);
  };

  useEffect(() => {
    const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") ?? false;
    const over = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      setDragging(true);
    };
    const leave = (event: DragEvent) => {
      if (!event.relatedTarget) setDragging(false);
    };
    const drop = async (event: DragEvent) => {
      if (!event.dataTransfer || !hasFiles(event)) return;
      event.preventDefault();
      setDragging(false);
      try {
        const { files, emptyFolders } = await filesFromDrop(event.dataTransfer.items);
        if (files.length === 0) return setProblem("There are no files in there.");
        choose(files);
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
          {props.to}
        </div>
        {/* With a key, or an open choice of files is lost when something above appears. */}
        <div class="choose" key="choose">
          <ChooseButton
            label="Choose files"
            class="button ink"
            describedBy={`${id}-recipient`}
            onOpen={props.onOpen}
            onChoose={choose}
            onProblem={setProblem}
          />
          <ChooseButton
            folder
            label="Choose folder"
            class="button ink"
            describedBy={`${id}-recipient`}
            onOpen={props.onOpen}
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
