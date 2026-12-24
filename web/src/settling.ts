import { useEffect, useState } from "preact/hooks";

/** How long taps are ignored after something changed under them. They were meant for what was there. */
export const SETTLE_MS = 500;

/**
 * The class "settling" for buttons that just turned into others, or "". It keeps the second tap of a
 * double tap from pressing the new one. The keyboard is not affected.
 */
export function useSettling(shown: unknown): string {
  const [settled, setSettled] = useState(shown);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(shown), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [shown]);
  return settled === shown ? "" : "settling";
}
