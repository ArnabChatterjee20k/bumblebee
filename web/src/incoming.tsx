import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ServerState, Transfer } from "./api";
import type { DirectTransfer } from "./direct";
import { directStatus } from "./direct-transfers";
import type { Handled } from "./handled";
import { senderName } from "./server-transfers";
import { SETTLE_MS } from "./settling";

/**
 * Files that wait for the person, to accept them or to download them. Accepted ones come
 * after them and stay, also when they have ended, until the person removes them.
 */
export type Waiting = { key: string; text: string; asks: boolean } & (
  | { direct: DirectTransfer }
  | { ready: Transfer }
);

export const sentYou = (transfer: Transfer, state: ServerState) =>
  `${senderName(transfer, state)} sent you ${transfer.label}`;

export function waitingFiles(
  direct: DirectTransfer[],
  state: ServerState | null,
  handled: Handled,
): Waiting[] {
  const offers = direct
    .filter(({ direction, status }) => direction === "receive" && status !== "declined")
    .map((transfer) => ({
      key: transfer.id,
      asks: transfer.status === "waiting",
      text:
        transfer.status === "waiting"
          ? `${transfer.peer.name} wants to send you ${transfer.label}`
          : `${transfer.label}: ${directStatus(transfer)}`,
      direct: transfer,
    }));
  if (!state) return offers;
  const ready = state.transfers
    .filter((transfer) => isForPerson(transfer, state) && !handled[transfer.id])
    .sort((a, b) => b.created - a.created)
    .map((transfer) => ({
      key: transfer.id,
      asks: true,
      text: sentYou(transfer, state),
      ready: transfer,
    }));
  const all = [...offers, ...ready];
  return [...all.filter(({ asks }) => asks), ...all.filter(({ asks }) => !asks)];
}

function isForPerson({ sender, recipient, complete }: Transfer, { me }: ServerState): boolean {
  // What the computer offers is already on it.
  const isOwn = sender === me.id || (sender === null && me.owner);
  return complete && !isOwn && recipient.kind !== "computer";
}

/** How long nobody must have touched anything before the page may move. */
const QUIET_MS = 1500;
const POINT_MS = 1500;
const TOUCHES = ["pointerdown", "pointermove", "keydown", "scroll"];

/**
 * Everything keeps its place, also when it was accepted, until something new comes to the top.
 * That moves everything below it. So it waits while the person is busy, and a
 * bar over the page says that it is there. The bar also shows when the page is scrolled down.
 */
export function useIncoming(waiting: Waiting[]) {
  const [placed, setPlaced] = useState(() => waiting.map(({ key }) => key));
  const [inView, setInView] = useState(true);
  const [settling, setSettling] = useState(false);
  const [isPointedAt, setPointedAt] = useState(false);
  const section = useRef<HTMLElement>(null);
  const below = useRef<HTMLElement>(null);
  const touchedAt = useRef(Number.NEGATIVE_INFINITY);
  const shown = placed.flatMap((key) => waiting.find((item) => item.key === key) ?? []);
  const keys = waiting.map(({ key }) => key).join();
  const shownKeys = shown.map(({ key }) => key).join();
  const place = () => setPlaced(waiting.map(({ key }) => key));

  useEffect(() => {
    const touched = () => {
      touchedAt.current = performance.now();
    };
    const options = { capture: true, passive: true };
    for (const type of TOUCHES) addEventListener(type, touched, options);
    return () => {
      for (const type of TOUCHES) removeEventListener(type, touched, options);
    };
  }, []);

  useEffect(() => {
    if (shown.length === waiting.length) return;
    let timer: ReturnType<typeof setTimeout>;
    const placeWhenQuiet = () => {
      const left = touchedAt.current + QUIET_MS - performance.now();
      if (left <= 0) place();
      else timer = setTimeout(placeWhenQuiet, left);
    };
    placeWhenQuiet();
    return () => clearTimeout(timer);
  }, [keys, shownKeys]);

  const settled = useRef(shown);
  useLayoutEffect(() => {
    const before = settled.current;
    settled.current = shown;
    if (before.map(({ key }) => key).join() === shownKeys) return;
    // The button that was used is gone, and the keyboard would start at the top again.
    if (shown.length < before.length && document.activeElement === document.body) {
      (section.current ?? below.current)?.focus({ preventScroll: true });
    }
    setSettling(true);
    const timer = setTimeout(() => setSettling(false), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [shownKeys]);

  const hasSection = shown.length > 0;
  useEffect(() => {
    if (!hasSection || !section.current) return setInView(true);
    const observer = new IntersectionObserver(
      ([entry]) => setInView(entry?.isIntersecting ?? true),
      { rootMargin: "-120px 0px 0px" },
    );
    observer.observe(section.current);
    return () => observer.disconnect();
  }, [hasSection]);

  const known = useRef(new Set(waiting.map(({ key }) => key)));
  useEffect(() => {
    const isNew = waiting.some(({ key }) => !known.current.has(key));
    known.current = new Set(waiting.map(({ key }) => key));
    // Browsers only allow it after the page was used.
    if (isNew && navigator.userActivation?.hasBeenActive) navigator.vibrate?.(200);
  }, [keys]);

  const asking = waiting.filter(({ asks }) => asks);
  const needsBar =
    asking.length > 0 && (asking.some(({ key }) => !placed.includes(key)) || !inView);
  const show = () => {
    place();
    // Without it nothing would seem to happen when the page is there already.
    setPointedAt(true);
    setTimeout(() => setPointedAt(false), POINT_MS);
    // The new cards are there after the next drawing.
    setTimeout(() => {
      section.current?.scrollIntoView({ block: "start" });
      section.current?.focus({ preventScroll: true });
    });
  };
  return { shown, section, below, settling, isPointedAt, show, bar: needsBar ? show : null };
}
