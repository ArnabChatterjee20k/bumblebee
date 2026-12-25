import { useEffect, useRef } from "preact/hooks";
import { isHandheld } from "./device-name";
import { WakeLock } from "./direct/wake-lock";

/**
 * A silent video keeps the screen on in Chrome on Android, where http has no wake lock. It only
 * does so when it is as large as the page, even though nobody can see it. One without sound does
 * not stop the person's music.
 */
function playUnseen(): { renew(): void; stop(): void } {
  const video = document.createElement("video");
  Object.assign(video, {
    src: `${import.meta.env.BASE_URL}screen-on.webm`,
    muted: true,
    loop: true,
    playsInline: true,
  });
  video.setAttribute("aria-hidden", "true");
  video.className = "screen-on";
  document.body.append(video);
  const renew = () => void video.play().catch(() => {});
  renew();
  return { renew, stop: () => video.remove() };
}

function holdLock(): { renew(): void; stop(): void } {
  const lock = new WakeLock();
  lock.hold(true);
  return { renew: () => lock.renew(), stop: () => lock.hold(false) };
}

/** Long enough for a short loss of the connection. After that only the battery would run empty. */
const PATIENCE_MS = 2 * 60_000;
const LOOK_MS = 1000;

/** Tells whether anything has moved lately. */
export class Motion {
  constructor(
    private bytes: number,
    private movedAt: number,
  ) {}

  look(bytes: number, now: number): boolean {
    if (bytes > this.bytes) this.movedAt = now;
    this.bytes = bytes;
    return now - this.movedAt < PATIENCE_MS;
  }
}

/** A phone that turns its screen off also stops what it is sending or receiving. */
export function useScreenOn(isRunning: boolean, transferred: () => number): void {
  const newest = useRef(transferred);
  newest.current = transferred;
  useEffect(() => {
    if (!isRunning || !isHandheld()) return;
    const keepOn = "wakeLock" in navigator ? holdLock : playUnseen;
    const motion = new Motion(newest.current(), performance.now());
    let screen: ReturnType<typeof keepOn> | null = keepOn();
    const timer = setInterval(() => {
      if (motion.look(newest.current(), performance.now())) {
        screen ??= keepOn();
      } else {
        screen?.stop();
        screen = null;
      }
    }, LOOK_MS);
    // The browser stops both while the page is out of sight.
    const onChange = () => {
      if (!document.hidden) screen?.renew();
    };
    document.addEventListener("visibilitychange", onChange);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onChange);
      screen?.stop();
    };
  }, [isRunning]);
}
