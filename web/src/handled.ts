import { useEffect, useState } from "preact/hooks";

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
  useEffect(() => {
    const changedInOtherTab = ({ key }: StorageEvent) => {
      if (key === KEY) setHandled(load());
    };
    addEventListener("storage", changedInOtherTab);
    return () => removeEventListener("storage", changedInOtherTab);
  }, []);
  const handle = (id: string, how: Handled[string]) => {
    const before = load();
    const kept = known.flatMap(({ id }) => (before[id] ? [[id, before[id]]] : []));
    const now = { ...Object.fromEntries(kept), [id]: how };
    localStorage.setItem(KEY, JSON.stringify(now));
    setHandled(now);
  };
  return { handled, handle };
}
