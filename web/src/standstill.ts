import { useEffect } from "preact/hooks";
import { isHandheld } from "./device-name";

/** Longer than the usual gaps between two steps of a transfer. */
const STILL_MS = 5000;
/** How long the page says so after the person is back. */
const TELL_MS = 20_000;
const LOOK_MS = 1000;

/**
 * Phones cut the network of a page a few seconds after it is out of sight. This finds out whether
 * that stopped a transfer, by looking at what has moved meanwhile.
 */
export class Standstill {
  private moved = 0;
  private movedAt = 0;
  private toldFrom = Number.NEGATIVE_INFINITY;

  leave(bytes: number, now: number): void {
    this.moved = bytes;
    this.movedAt = now;
  }

  look(bytes: number, now: number): void {
    if (bytes <= this.moved) return;
    this.moved = bytes;
    this.movedAt = now;
  }

  comeBack(bytes: number, now: number): void {
    this.look(bytes, now);
    if (now - this.movedAt > STILL_MS) this.toldFrom = now;
  }

  isRecent(now: number): boolean {
    return now - this.toldFrom < TELL_MS;
  }
}

const away = new Standstill();

/** For phones and tablets: how to keep a transfer going, or that it did not go on by itself. */
export function stayHint(both = false): string {
  if (!isHandheld()) return `Keep this page open${both ? " on both devices" : ""}.`;
  if (away.isRecent(performance.now())) {
    return "It stood still while the screen was off or another app was open. It goes on now.";
  }
  return `Keep the screen on and this page in front${both ? ", on both devices" : ""}.`;
}

/** Watches what is running while the page is out of sight. */
export function useStandstill(isRunning: boolean, transferred: () => number): void {
  useEffect(() => {
    if (!isRunning || !isHandheld()) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const onChange = () => {
      clearInterval(timer);
      if (document.hidden) {
        away.leave(transferred(), performance.now());
        timer = setInterval(() => away.look(transferred(), performance.now()), LOOK_MS);
      } else if (timer !== undefined) {
        timer = undefined;
        away.comeBack(transferred(), performance.now());
      }
    };
    document.addEventListener("visibilitychange", onChange);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onChange);
    };
  }, [isRunning]);
}
