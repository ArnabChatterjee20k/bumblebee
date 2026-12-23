/** Keeps the screen on, where the browser allows it: only on https and localhost. */
export class WakeLock {
  private wanted = false;
  private lock: Promise<WakeLockSentinel> | null = null;

  hold(wanted: boolean): void {
    if (wanted === this.wanted) return;
    this.wanted = wanted;
    if (wanted) this.renew();
    else {
      this.lock?.then((lock) => lock.release()).catch(() => {});
      this.lock = null;
    }
  }

  /** The browser takes the lock away whenever the page is hidden. */
  renew(): void {
    if (!this.wanted || !("wakeLock" in navigator)) return;
    this.lock = navigator.wakeLock.request("screen");
    this.lock.catch(() => {});
  }
}
