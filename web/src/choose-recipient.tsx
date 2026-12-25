import type { ComponentChildren } from "preact";
import { useId, useLayoutEffect, useRef, useState } from "preact/hooks";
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
  if (direct && !target.peerId) return "Can’t be reached directly";
  if (target.key === COMPUTER) return direct ? "The page open there" : "Saves it in its folder";
  if (target.kind === "everyone") return "All devices, also ones that connect later";
  return target.online ? "Online" : "Not here now. Gets it later";
};

/** The number of a device with a common name. */
const MARK = / #\w{4}$/;

const longest = (texts: string[]) => texts.reduce((a, b) => (b.length > a.length ? b : a));

/** The longest that can be said about it, whatever happens to it while the list is open. */
const longestAbout = (target: Target, ways: boolean[]) => {
  const both = [true, false];
  return longest(
    ways.flatMap((direct) =>
      both.flatMap((online) =>
        [null, "reachable"].flatMap((peerId) =>
          both.map((isGone) => about({ target: { ...target, online, peerId }, isGone }, direct)),
        ),
      ),
    ),
  );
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
  // A row that moved under a finger would send the files to someone else.
  const rows = useRef<Row[]>([]);
  rows.current = keepPlaces(rows.current, props.targets);
  const hasWays = state !== null;
  const direct = !hasWays || prefersDirect;
  const [awayAtFirst] = useState(() => new Set(foldAway(props.targets).map(({ key }) => key)));
  const isFolded = ({ target }: Row) => awayAtFirst.has(target.key);
  const through = `${state?.computer} passes it on, now or later. You can close this page once it’s sent.`;
  const pickWay = (isDirect: boolean) => {
    setPrefersDirect(isDirect);
    rememberWay(isDirect);
  };
  const list = useRef<HTMLUListElement>(null);
  const settling = useStill(list);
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
            {/* Another one with this name gives it a number, at most this wide. */}
            <Roomy class="target-title" for={`${target.name.replace(MARK, "")} #DDDD`}>
              <span class="target-name" id={`${id}-${target.key}`}>
                {target.name}
              </span>
            </Roomy>
            <Roomy
              class="target-about"
              for={longestAbout(target, hasWays ? [true, false] : [true])}
            >
              <span id={`${id}-${target.key}-about`}>{about(item, direct)}</span>
            </Roomy>
          </span>
        </button>
      </li>
    );
  };
  const folded = rows.current.filter(isFolded);
  const unfolded = rows.current.filter((item) => !isFolded(item));
  const [countAtFirst] = useState(unfolded.length);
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
      {hasWays && (
        <fieldset class="routes">
          <legend class="visually-hidden">How to send</legend>
          <div class="ways">
            <Way
              id={`${id}-through`}
              name="Through a computer"
              checked={!direct}
              onChoose={() => pickWay(false)}
            />
            <Way
              id={`${id}-directly`}
              name="Directly"
              checked={direct}
              onChoose={() => pickWay(true)}
            />
          </div>
          <Roomy class="route-about" for={longest([through, DIRECTLY])}>
            <span id={`${id}-through-about`} hidden={direct}>
              {through}
            </span>
            <span id={`${id}-directly-about`} hidden={!direct}>
              {DIRECTLY}
            </span>
          </Roomy>
        </fieldset>
      )}
      <ul
        ref={list}
        class={settling ? "targets settling" : "targets"}
        aria-labelledby={`${id}-title`}
      >
        {unfolded.slice(0, countAtFirst).map(row)}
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
        {/* After everything that was there, or a tap on that would send the files to them. */}
        {unfolded.slice(countAtFirst).map(row)}
      </ul>
    </div>
  );
}

const DIRECTLY = "Straight to it. Someone there has to accept it. Keep this page open on both.";

/** Takes as much room as the longer text would, so that nothing moves when the text changes. */
const Roomy = (props: { for: string; class?: string; children: ComponentChildren }) => (
  <span class={`roomy ${props.class ?? ""}`} data-room={props.for}>
    {props.children}
  </span>
);

/**
 * Whether taps are ignored: right after the list opens, because the last tap in the browser's own
 * window can be a double tap, and if a row moved after all, for example with a new name.
 */
function useStill(list: { current: HTMLElement | null }): boolean {
  const [settling, setSettling] = useState(true);
  const places = useRef<number[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useLayoutEffect(() => {
    const before = places.current;
    places.current = [...(list.current?.children ?? [])].map(
      (row) => (row as HTMLElement).offsetTop,
    );
    if (before.length > 0 && before.every((place, row) => place === places.current[row])) return;
    setSettling(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setSettling(false), SETTLE_MS);
  });
  useLayoutEffect(() => () => clearTimeout(timer.current), []);
  return settling;
}

const Way = (props: { id: string; name: string; checked: boolean; onChoose: () => void }) => (
  <label class="route">
    <input
      type="radio"
      name="route"
      checked={props.checked}
      aria-labelledby={props.id}
      aria-describedby={`${props.id}-about`}
      onChange={props.onChoose}
    />
    <span class="route-name" id={props.id}>
      {props.name}
    </span>
  </label>
);
