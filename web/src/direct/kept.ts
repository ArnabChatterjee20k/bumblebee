/** What should be stored here. */
export interface Kept {
  pin: boolean;
  /** Devices connected with a code or a link. */
  paired: boolean;
}

/**
 * Remembers outside the database that something was stored, but not what. When the disk is full,
 * Chrome 153 deletes the database and leaves this.
 */
export class KeptMark {
  constructor(private readonly key: string) {}

  get(): Kept {
    const nothing = { pin: false, paired: false };
    try {
      return { ...nothing, ...JSON.parse(localStorage.getItem(this.key) ?? "{}") };
    } catch {
      return nothing;
    }
  }

  set(changes: Partial<Kept>): void {
    try {
      localStorage.setItem(this.key, JSON.stringify({ ...this.get(), ...changes }));
    } catch {
      // Without it nothing can be noticed, but everything else works.
    }
  }
}

/** What to tell the person, or null when nothing is gone. */
export function lostText({ pin, paired }: Kept): string | null {
  if (!pin && !paired) return null;
  return [
    "Your browser deleted what this page had stored, perhaps because the disk was full.",
    pin && "The PIN to send to this device directly is gone: set it again in the settings.",
    paired && "The devices you connected with a code are gone: connect them again.",
  ]
    .filter(Boolean)
    .join(" ");
}
