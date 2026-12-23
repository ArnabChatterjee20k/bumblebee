const TRIES = 5;
/** Against someone who pretends to be a new device for every try. */
const TRIES_FROM_ALL = 30;
const FORGET_AFTER = 10 * 60 * 1000;

/** Counts wrong PINs per device, across connections. */
export class PinGuard {
  private wrong: { who: string; at: number }[] = [];

  /** `names` are all names of one device. */
  isBlocked(names: string[]): boolean {
    this.wrong = this.wrong.filter(({ at }) => Date.now() - at < FORGET_AFTER);
    const tries = names.map((name) => this.wrong.filter(({ who }) => who === name).length);
    return Math.max(...tries) >= TRIES || this.wrong.length >= TRIES_FROM_ALL * names.length;
  }

  countWrong(names: string[]): void {
    for (const who of names) this.wrong.push({ who, at: Date.now() });
  }
}
