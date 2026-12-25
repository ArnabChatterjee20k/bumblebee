import { useEffect, useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { ChooseComputer } from "./choose-computer";
import { onComputer } from "./device-name";
import type { OutgoingFile, Peer } from "./direct";
import { filesFromDrop } from "./files";
import { Icon } from "./icons";
import type { Session } from "./session";
import {
  type Choice,
  COMPUTER,
  choose,
  currentChoice,
  defaultTarget,
  earlierChoice,
  findEarlier,
  foldAway,
  goesDirectly,
  listTargets,
  onlyTarget,
  rememberChoice,
  type Target,
} from "./targets";
import { ChooseButton, errorText } from "./ui";

const about = (target: Target): string => {
  if (target.key === COMPUTER) return "Computer";
  if (target.kind === "everyone") return "All devices, also ones that connect later";
  return target.online ? "Online" : "Not here right now";
};

/** Why nothing can be sent right now, and what to do. */
function awayText({ target }: Choice, removed: boolean, targets: Target[]): string {
  const { name } = target;
  if (removed && target.recipient) {
    return `${name} was removed from the list. Choose who to send to.`;
  }
  if (removed) {
    const isHere = targets.some((t) => t.kind === "device" && t.online && t.name === name);
    return isHere
      ? `The connection to ${name} was interrupted. Tap ${name} again to send files there.`
      : `${name} is no longer connected. Choose who to send to.`;
  }
  const otherWay = target.key === COMPUTER ? "Save it there" : "Through a computer";
  return `${name} can’t be reached directly right now. Open bumblebee there, or choose “${otherWay}”.`;
}

export function SendPanel(props: {
  session: Session | null;
  peers: Peer[];
  onSendDirectly: (peerId: string, files: OutgoingFile[]) => Promise<void>;
  /** Set when devices only show up here once people connect them. Opens the choice of files for one. */
  chooseFor?: { current: ((peer: Peer) => void) | null };
}) {
  const { session, peers, onSendDirectly } = props;
  const [chosen, setChosen] = useState<Choice | null>(null);
  const [earlier] = useState(earlierChoice);
  const [waysUsedFor, setWaysUsedFor] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [showsAway, setShowsAway] = useState(false);
  const [pickedInFold, setPickedInFold] = useState<string | null>(null);
  const [choosingComputer, setChoosingComputer] = useState(false);
  const id = useId();

  const state = session?.state ?? null;
  const present = listTargets(state, peers).filter(
    (target) => !(onComputer() && target.key === COMPUTER),
  );
  const last = chosen ?? (earlier && findEarlier(earlier, present)) ?? null;
  // Of devices that people connect themselves, another one never takes the place of one that left.
  const again = last && props.chooseFor ? { ...last, isDefault: false } : last;
  const current = currentChoice(
    again,
    present,
    props.chooseFor
      ? onlyTarget(present) // which people have just connected themselves
      : // Files meant for someone who can't be found again must not go to the computer instead.
        earlier
        ? undefined
        : defaultTarget(present),
  );
  const { choice = null, targets = present, ready = false, removed = false } = current ?? {};
  const target = removed ? undefined : choice?.target;
  // Keep the default too, so that it does not move when someone else arrives, and keep the newest
  // name and id.
  useEffect(() => {
    // Not when something was tapped since this was drawn.
    setChosen((now) => (now === chosen ? choice : now));
    // With its newest name.
    if (chosen && choice && !choice.isDefault && target) rememberChoice(choice);
  }, [target?.key, target?.name, target?.peerId]);

  const isDirect = choice !== null && goesDirectly(choice);

  // Once used, the choice of way stays on the screen, also when only one is possible right now.
  const showsWays =
    target?.recipient && (target.peerId || choice?.direct || target.key === waysUsedFor);

  const pick = (option: Choice) => {
    setChosen(option);
    rememberChoice(option);
    setProblem(null);
  };

  /** Whoever taps "Choose files" means the device on the screen, also if it was only the default. */
  const keepChoice = () => {
    if (choice) pick({ ...choice, isDefault: false });
  };

  const panel = useRef<HTMLElement>(null);
  if (props.chooseFor) {
    props.chooseFor.current = (peer) => {
      // It may have come so lately that it is not in the list yet.
      const [option] = listTargets(null, [peer]);
      if (option) pick(choose(option));
      panel.current?.querySelector<HTMLInputElement>("input[type=file]")?.click();
    };
  }

  const pickWay = (option: Choice) => {
    pick(option);
    setWaysUsedFor(option.target.key);
  };

  const send = async (files: OutgoingFile[]) => {
    setProblem(null);
    if (removed) return setProblem("Nothing was sent. Choose who to send to first.");
    if (!choice || !target) return;
    // The device may have left while the files were being chosen.
    if (!ready) {
      setProblem(`Nothing was sent. When ${target.name} is back, choose the files again.`);
    } else if (isDirect && target.peerId) {
      await onSendDirectly(target.peerId, files).catch((error) => setProblem(errorText(error)));
    } else if (!isDirect && target.recipient) {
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
      if (removed) return send([]);
      if (!target) {
        return setProblem(
          targets.length === 0
            ? "Connect another device first, then drop your files."
            : "Nothing was sent. Choose who gets the files, then drop them again.",
        );
      }
      if (!ready) return send([]);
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

  // One that was picked in the open fold keeps its place there until the fold is closed.
  const folded = foldAway(targets, target?.key === pickedInFold ? undefined : target?.key);
  // Its row is another one when it moves into the fold or out of it, and the keyboard was on it.
  const list = useRef<HTMLDivElement>(null);
  const hadFocus = list.current?.querySelector("input:focus")?.id;
  useLayoutEffect(() => {
    if (hadFocus && document.activeElement === document.body) {
      document.getElementById(hadFocus)?.focus({ preventScroll: true });
    }
  });
  const row = (option: Target) => (
    <label class="target" key={option.key}>
      <input
        type="radio"
        id={`${id}-${option.key}-choice`}
        name={`${id}-target`}
        checked={option.key === target?.key}
        aria-labelledby={`${id}-${option.key}`}
        aria-describedby={`${id}-${option.key}-about`}
        onChange={() => {
          setPickedInFold(folded.includes(option) ? option.key : null);
          pick(choose(option));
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
  );

  return (
    <section ref={panel} class="send-panel" aria-labelledby={`${id}-title`}>
      <h1 id={`${id}-title`}>Send to</h1>
      {targets.length === 0 ? (
        <p class="no-targets">
          {session
            ? "No other device is connected yet. Tap “Add device” and scan the code with your phone."
            : props.chooseFor
              ? "No other device is connected yet. Tap “Add device” and scan the code with the other device."
              : "Open this page on your other device too. If it doesn’t show up here, tap “Add device”."}
        </p>
      ) : (
        <div ref={list} class="targets" role="radiogroup" aria-labelledby={`${id}-title`}>
          {targets.filter((option) => !folded.includes(option)).map(row)}
          {folded.length > 0 && (
            <button
              type="button"
              class="fold"
              aria-expanded={showsAway}
              onClick={() => {
                setShowsAway(!showsAway);
                setPickedInFold(null);
              }}
            >
              Not here right now ({folded.length})
              <Icon name="more" />
            </button>
          )}
          {showsAway && folded.map(row)}
        </div>
      )}
      {choice && target && showsWays && (
        <fieldset class="routes">
          <legend>How to send</legend>
          <Route
            id={`${id}-through`}
            name={target.key === COMPUTER ? "Save it there" : "Through a computer"}
            about={
              target.key === COMPUTER
                ? "Goes into its folder. Nobody has to accept it."
                : `${state?.computer} passes it on, now or later. You can close this page once it’s sent.`
            }
            checked={!isDirect}
            onChoose={() => pickWay({ ...choice, isDefault: false, direct: false })}
          />
          <Route
            id={`${id}-directly`}
            name="Directly"
            about={
              target.key === COMPUTER
                ? "To the page open in its browser. Someone there has to accept it."
                : "Straight to the other device. Keep this page open on both."
            }
            checked={isDirect}
            onChoose={() => pickWay({ ...choice, isDefault: false, direct: true })}
          />
        </fieldset>
      )}
      {state && (
        <p class="relay">
          <span>
            Computer in use <strong>{state.computer}</strong>
          </span>
          <button
            type="button"
            class="button"
            aria-label="Change computer"
            onClick={() => setChoosingComputer(true)}
          >
            Change
          </button>
        </p>
      )}
      {state && choosingComputer && (
        <ChooseComputer
          current={state.computer}
          ownName={state.me.name}
          nearby={state.nearby}
          onClose={() => setChoosingComputer(false)}
        />
      )}
      <p class="away" aria-live="polite">
        {choice && !ready && awayText(choice, removed, targets)}
      </p>
      {targets.length > 0 && !removed && (
        <p class="recipient" id={`${id}-recipient`}>
          {target ? (
            <>
              To <strong>{target.name}</strong>
              {showsWays && isDirect && ", directly"}
            </>
          ) : (
            <>
              First choose who gets the files.
              {earlier && !chosen && ` It was ${earlier.name} before.`}
            </>
          )}
        </p>
      )}
      {/* With a key, or it is made anew when the list appears, and a choice that is open is lost. */}
      <div class="choose" key="choose">
        <ChooseButton
          label="Choose files"
          class="button ink"
          disabled={!ready}
          describedBy={`${id}-recipient`}
          onOpen={keepChoice}
          onChoose={send}
          onProblem={setProblem}
        />
        <ChooseButton
          folder
          label="Choose folder"
          class="button ink"
          disabled={!ready}
          describedBy={`${id}-recipient`}
          onOpen={keepChoice}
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
          <p>
            {!target &&
              (targets.length === 0
                ? "Connect another device first"
                : "First choose who gets the files")}
            {target && (ready ? `Drop to send to ${target.name}` : `${target.name} is not here`)}
          </p>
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
