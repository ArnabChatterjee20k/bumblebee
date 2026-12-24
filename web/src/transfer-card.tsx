import type { ComponentChildren } from "preact";
import { useEffect, useId, useRef } from "preact/hooks";
import { formatFiles, formatSize, formatTimeLeft, percent } from "./format";

export interface Progress {
  done: number;
  size: number;
  /** Bytes per second; 0 when unknown. */
  speed: number;
  moving: boolean;
}

/** One transfer, whichever way it travels. */
export function TransferCard(props: {
  /** Goes before the label, as in "Anna’s phone sent you beach.mp4". */
  intro?: string;
  label: string;
  /** "To Anna’s phone", "From my-laptop". */
  who?: string;
  files: number;
  size: number;
  status: string | null;
  problem?: boolean;
  progress: Progress | null;
  /** Bring the card into view when it appears, for what this page just started. */
  reveal?: boolean;
  children?: ComponentChildren;
}) {
  const id = useId();
  const card = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (props.reveal) card.current?.scrollIntoView({ block: "nearest" });
  }, []);
  return (
    <li ref={card} class="card" aria-labelledby={id}>
      <h3 class="card-title">
        {props.intro} <span id={id}>{props.label}</span>
      </h3>
      <p class="card-facts">
        {props.who && `${props.who} · `}
        {/* While it is on its way, every line counts on a small phone. */}
        {props.files > 1 || !props.progress ? `${formatFiles(props.files)}, ` : ""}
        {formatSize(props.size)}
      </p>
      {props.progress && <ProgressBar {...props.progress} label={props.label} />}
      {props.status && (
        <p class={props.problem ? "card-status error" : "card-status"}>{props.status}</p>
      )}
      {props.children}
    </li>
  );
}

function ProgressBar({ done, size, speed, moving, label }: Progress & { label: string }) {
  const value = percent(done, size);
  return (
    <div class={moving ? "progress moving" : "progress"}>
      <div
        class="track"
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={value}
      >
        <div class="fill" style={{ width: `${size === 0 ? 0 : (done / size) * 100}%` }} />
      </div>
      <p class="progress-numbers">
        <strong>{value}%</strong>
        <span>{formatSize(done)} done</span>
        <span class="speed">
          {moving &&
            speed > 0 &&
            `${formatSize(speed)}/s, ${formatTimeLeft((size - done) / speed)}`}
        </span>
      </p>
    </div>
  );
}
