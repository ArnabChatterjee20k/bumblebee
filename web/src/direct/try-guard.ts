const WARN_AFTER = 5;
export const REFUSE_AFTER = 20;
export const FORGET_AFTER = 10 * 60 * 1000;

/**
 * Someone in between needs many offers until the check number is the same on both devices. So this
 * counts those that nobody answered, from all devices together, because ids are easily made up.
 */
export class TryGuard {
  private tries: { at: number }[] = [];

  /** Counts from now on, until it is forgiven. */
  count(): { at: number } {
    const one = { at: Date.now() };
    this.tries.push(one);
    return one;
  }

  forgive(one: { at: number }): void {
    this.tries = this.tries.filter((other) => other !== one);
  }

  get isSuspicious(): boolean {
    return this.recent >= WARN_AFTER;
  }

  get recent(): number {
    this.tries = this.tries.filter(({ at }) => Date.now() - at < FORGET_AFTER);
    return this.tries.length;
  }
}
