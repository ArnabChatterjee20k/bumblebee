import { useEffect } from "preact/hooks";
import { isHandheld } from "./device-name";
import { WakeLock } from "./direct/wake-lock";

/**
 * A silent video keeps the screen on in Chrome on Android, where http has no wake lock. It only
 * does so when it is as large as the page, even though nobody can see it. One without sound does
 * not stop the person's music.
 */
function playUnseen(): { renew(): void; stop(): void } {
  const video = document.createElement("video");
  Object.assign(video, { src: "/screen-on.webm", muted: true, loop: true, playsInline: true });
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

/** A phone that turns its screen off also stops what it is sending or receiving. */
export function useScreenOn(isRunning: boolean): void {
  useEffect(() => {
    if (!isRunning || !isHandheld()) return;
    const screen = "wakeLock" in navigator ? holdLock() : playUnseen();
    // The browser stops both while the page is out of sight.
    const onChange = () => {
      if (!document.hidden) screen.renew();
    };
    document.addEventListener("visibilitychange", onChange);
    return () => {
      document.removeEventListener("visibilitychange", onChange);
      screen.stop();
    };
  }, [isRunning]);
}
