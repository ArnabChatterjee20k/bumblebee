import { useState } from "preact/hooks";

/** What the person did with files that were ready for them: got them, or put them off. */
export type Handled = Record<string, "downloaded" | "later">;

const KEY = "bumblebee.handled";

function load(): Handled {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}");
  } catch {
    return {};
  }
}

/** Remembered on this device, by transfer. Only what is still in `known` is kept. */
export function useHandled(known: { id: string }[]) {
  const [handled, setHandled] = useState(load);
  const handle = (id: string, how: Handled[string]) => {
    const kept = known.flatMap(({ id }) => (handled[id] ? [[id, handled[id]]] : []));
    const now = { ...Object.fromEntries(kept), [id]: how };
    localStorage.setItem(KEY, JSON.stringify(now));
    setHandled(now);
  };
  return { handled, handle };
}
