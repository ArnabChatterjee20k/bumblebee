import { useEffect, useId, useState } from "preact/hooks";
import type { Direct, OutgoingFile } from "./direct";
import { filesFromDrop } from "./files";
import type { Session } from "./session";
import { defaultTarget, findTarget, listTargets, type Target } from "./targets";
import { ChooseButton, errorText } from "./ui";
import { Icon } from "./icons";

/** The page is open on the computer that runs bumblebee. */
const onComputer = /^(localhost|127\.|\[::1\])/.test(location.hostname);

const about = (target: Target): string => {
  if (target.kind === "computer") return "Computer";
  if (target.kind === "everyone") return "All connected devices";
  if (!target.online) return "Not here right now";
  return target.recipient ? "Online" : "Online, direct";
};

export function SendPanel({ session, direct }: { session: Session | null; direct: Direct }) {
  const [chosen, setChosen] = useState<Target | null>(null);
  const [wantsDirect, setWantsDirect] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const id = useId();

  const state = session?.state ?? null;
  const targets = listTargets(state, direct.state.peers).filter(
    (target) => !(onComputer && target.kind === "computer"),
  );
  const target = findTarget(targets, chosen) ?? defaultTarget(targets, onComputer);
  // Keep the default too, so that it does not move when someone else arrives.
  useEffect(() => {
    if (target && target.key !== chosen?.key) setChosen(target);
  }, [target?.key]);

  const canDoBoth = target?.recipient != null && target.peerId !== null;
  const sendsDirectly = target?.peerId != null && (wantsDirect || !target.recipient);

  const send = async (files: OutgoingFile[]) => {
    setProblem(null);
    if (!target) return;
    if (sendsDirectly && target.peerId) {
      await direct.send(target.peerId, files).catch((error) => setProblem(errorText(error)));
    } else if (target.recipient) {
      session?.send(target.recipient, files);
    }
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
      if (!target) return setProblem("Connect another device first, then drop your files.");
      try {
        const { files, emptyFolders } = await filesFromDrop(event.dataTransfer.items);
        if (files.length === 0) return setProblem("There are no files in there.");
        await send(files);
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
    <section class="send" aria-labelledby={`${id}-title`}>
      <h1 id={`${id}-title`}>Send to</h1>
      {targets.length === 0 ? (
        <p class="no-targets">
          {session
            ? "No other device is connected yet. Tap “Add device” and scan the code with your phone."
            : "Open this page on your other device too. If it doesn’t show up here, tap “Add device”."}
        </p>
      ) : (
        <div class="targets" role="radiogroup" aria-labelledby={`${id}-title`}>
          {targets.map((option) => (
            <label class="target" key={option.key}>
              <input
                type="radio"
                name={`${id}-target`}
                checked={option.key === target?.key}
                aria-labelledby={`${id}-${option.key}`}
                aria-describedby={`${id}-${option.key}-about`}
                onChange={() => {
                  setChosen(option);
                  setWantsDirect(false);
                }}
              />
              <span class={option.online ? "cell" : "cell offline"}>
                <Icon name={option.kind} />
              </span>
              <span class="target-text">
                <span class="target-name" id={`${id}-${option.key}`}>
                  {option.name}
                </span>
                <span class="target-about" id={`${id}-${option.key}-about`}>
                  {about(option)}
                </span>
              </span>
            </label>
          ))}
        </div>
      )}
      {canDoBoth && (
        <fieldset class="routes">
          <legend>How to send</legend>
          <Route
            id={`${id}-through`}
            name={`Through ${state?.computer}`}
            about="You can close this page once it’s sent. They can download it later."
            checked={!sendsDirectly}
            onChoose={() => setWantsDirect(false)}
          />
          <Route
            id={`${id}-directly`}
            name="Directly"
            about="Straight to the other device. Keep this page open on both."
            checked={sendsDirectly}
            onChoose={() => setWantsDirect(true)}
          />
        </fieldset>
      )}
      <div class="choose">
        <ChooseButton
          label="Choose files"
          class="button ink"
          disabled={!target}
          onChoose={send}
          onProblem={setProblem}
        />
        <ChooseButton
          folder
          label="Choose folder"
          class="button ink"
          disabled={!target}
          onChoose={send}
          onProblem={setProblem}
        />
      </div>
      <p class="drop-hint">Or drop files and folders anywhere on this page.</p>
      <p class="send-problem" role="alert">
        {problem}
      </p>
      {dragging && (
        <div class="drop-zone" aria-hidden="true">
          <p>{target ? `Drop to send to ${target.name}` : "Connect another device first"}</p>
        </div>
      )}
    </section>
  );
}

const Route = (props: {
  id: string;
  name: string;
  about: string;
  checked: boolean;
  onChoose: () => void;
}) => (
  <label class="route">
    <input
      type="radio"
      name="route"
      checked={props.checked}
      aria-labelledby={props.id}
      aria-describedby={`${props.id}-about`}
      onChange={props.onChoose}
    />
    <span>
      <span class="route-name" id={props.id}>
        {props.name}
      </span>
      <span class="route-about" id={`${props.id}-about`}>
        {props.about}
      </span>
    </span>
  </label>
);
