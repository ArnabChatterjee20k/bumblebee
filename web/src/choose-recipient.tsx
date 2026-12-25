import { useEffect, useId, useRef, useState } from "preact/hooks";
import type { ServerState } from "./api";
import type { OutgoingFile } from "./direct";
import { howChosen } from "./files";
import { formatFiles, formatSize } from "./format";
import { Icon } from "./icons";
import { SETTLE_MS } from "./settling";
import {
  COMPUTER,
  foldAway,
  keepPlaces,
  type Row,
  rememberWay,
  type Target,
  wayBefore,
} from "./targets";
import { StepTitle } from "./ui";

const about = ({ target, isGone }: Row, direct: boolean): string => {
  if (isGone) return "No longer connected";
  if (direct && !target.peerId) return "Can’t be reached directly right now";
  if (target.key === COMPUTER) return direct ? "The page open there" : "Saves it in its folder";
  if (target.kind === "everyone") return "All devices, also ones that connect later";
  return target.online ? "Online" : "Not here right now. Gets it later";
};

export function describeFiles(files: OutgoingFile[]): string {
  const size = formatSize(files.reduce((sum, { file }) => sum + file.size, 0));
  const [first] = files;
  if (files.length === 1 && first && !first.path.includes("/")) return `${first.path}, ${size}`;
  const folder = howChosen(files) === "folder" ? `${first?.path.split("/")[0]}, ` : "";
  return `${folder}${formatFiles(files.length)}, ${size}`;
}

/** The files are chosen. A tap on a device sends them there. */
export function ChooseRecipient(props: {
  files: OutgoingFile[];
  targets: Target[];
  state: ServerState | null;
  /** Someone who has just connected to get these files. */
  newcomer: string | null;
  onSend: (target: Target, direct: boolean) => void;
  onOther: () => void;
}) {
  const { state } = props;
  const [prefersDirect, setPrefersDirect] = useState(wayBefore);
  const [showsAway, setShowsAway] = useState(false);
  const id = useId();
  // The last tap in the browser's own window can be a double tap.
  const [settling, setSettling] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setSettling(false), SETTLE_MS);
    return () => clearTimeout(timer);
  }, []);
  // A row that moved under a finger would send the files to someone else.
  const rows = useRef<Row[]>([]);
  rows.current = keepPlaces(rows.current, props.targets);
  // They stay once they were shown, or they would vanish under the finger that picks one.
  const showedWays = useRef(prefersDirect);
  showedWays.current ||= rows.current.some(({ target }) => target.peerId);
  const hasWays = state !== null && showedWays.current;
  const direct = state === null || (hasWays && prefersDirect);
  const [awayAtFirst] = useState(() => new Set(foldAway(props.targets).map(({ key }) => key)));
  const isFolded = ({ target }: Row) => awayAtFirst.has(target.key);
  const pickWay = (isDirect: boolean) => {
    setPrefersDirect(isDirect);
    rememberWay(isDirect);
  };
  const row = (item: Row) => {
    const { target, isGone } = item;
    return (
      <li class="target-row" key={target.key}>
        <button
          type="button"
          class="target"
          disabled={isGone || (direct ? !target.peerId : !target.recipient)}
          aria-labelledby={`${id}-${target.key}`}
          aria-describedby={`${id}-${target.key}-about`}
          onClick={() => props.onSend(target, direct)}
        >
          <span class={target.online && !isGone ? "cell" : "cell offline"}>
            <Icon name={target.kind} />
          </span>
          <span class="target-text">
            <span class="target-name" id={`${id}-${target.key}`}>
              {target.name}
            </span>
            <span class="target-about" id={`${id}-${target.key}-about`}>
              {about(item, direct)}
            </span>
          </span>
        </button>
      </li>
    );
  };
  const folded = rows.current.filter(isFolded);
  return (
    <div class="invite">
      <StepTitle id={`${id}-title`}>Who gets it?</StepTitle>
      <p class="untrusted">{describeFiles(props.files)}</p>
      <p class="untrusted" role="status">
        {props.newcomer && (
          <>
            <strong>{props.newcomer}</strong> is connected now. Tap it to send.
          </>
        )}
      </p>
      <ul class={settling ? "targets settling" : "targets"} aria-labelledby={`${id}-title`}>
        {rows.current.filter((item) => !isFolded(item)).map(row)}
        {folded.length > 0 && (
          <li class="target-row" key="fold">
            <button
              type="button"
              class="fold"
              aria-expanded={showsAway}
              onClick={() => setShowsAway(!showsAway)}
            >
              Not here right now ({folded.length})
              <Icon name="more" />
            </button>
          </li>
        )}
        {showsAway && folded.map(row)}
        <li class="target-row" key="other">
          <button type="button" class="target" onClick={props.onOther}>
            <span class="cell">
              <Icon name="add" />
            </span>
            <span class="target-text">
              <span class="target-name">Another device</span>
              <span class="target-about">Shows a code to scan</span>
            </span>
          </button>
        </li>
      </ul>
      {hasWays && (
        <fieldset class="routes">
          <legend>How to send</legend>
          <Way
            id={`${id}-through`}
            name="Through a computer"
            about={`${state?.computer} passes it on, now or later. You can close this page once it’s sent.`}
            checked={!direct}
            onChoose={() => pickWay(false)}
          />
          <Way
            id={`${id}-directly`}
            name="Directly"
            about="Straight to the other device. Someone there has to accept it. Keep this page open on both."
            checked={direct}
            onChoose={() => pickWay(true)}
          />
        </fieldset>
      )}
    </div>
  );
}

const Way = (props: {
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
