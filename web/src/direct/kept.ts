/** What should be stored here. */
export interface Kept {
  pin: boolean;
  /** Devices connected with a code or a link. */
  paired: boolean;
}

/** The longest that Chrome keeps a cookie. Every start of the page begins it anew. */
const COOKIE_SECONDS = 400 * 24 * 60 * 60;

/**
 * Remembers outside the database that something was stored, but not what. When the disk is full,
 * Chrome 153 deletes the database, and when it starts then, localStorage too. Safari keeps cookies
 * for 7 days only. So it is in both places.
 */
export class KeptMark {
  constructor(private readonly key: string) {}

  get(): Kept {
    const kept = [this.inStorage, this.inCookie].map(read);
    return {
      pin: kept.some(({ pin }) => pin === true),
      paired: kept.some(({ paired }) => paired === true),
    };
  }

  set(changes: Partial<Kept>): void {
    const text = JSON.stringify({ ...this.get(), ...changes });
    // biome-ignore lint/suspicious/noDocumentCookie: the other way does not exist on plain http.
    document.cookie = `${this.cookie}=${encodeURIComponent(text)}; path=${import.meta.env.BASE_URL}; max-age=${COOKIE_SECONDS}; samesite=strict`;
    try {
      localStorage.setItem(this.key, text);
    } catch {
      // The cookie is enough.
    }
  }

  private readonly inStorage = () => localStorage.getItem(this.key);

  private readonly inCookie = () => {
    const pairs = document.cookie.split("; ").map((pair) => pair.split("="));
    return decodeURIComponent(pairs.find(([name]) => name === this.cookie)?.[1] ?? "");
  };

  /** Pages on other ports of the same computer share the cookies, and so do http and https. */
  private get cookie(): string {
    return `${this.key}.${location.protocol.replace(":", "")}.${location.port}`;
  }
}

function read(from: () => string | null): Partial<Kept> {
  try {
    return JSON.parse(from() || "{}");
  } catch {
    return {}; // Without it nothing can be noticed, but everything else works.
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
