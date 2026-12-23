import { useEffect, useReducer } from "preact/hooks";

/** Something that tells its listeners when it changed. */
export class Observable {
  private listeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  protected changed(): void {
    for (const listener of this.listeners) listener();
  }
}

const REDRAW_MS = 100;

/** Redraws the component after changes, at most ten times a second. */
export function useChanges(source: { subscribe(listener: () => void): () => void } | null): void {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (!source) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = source.subscribe(() => {
      timer ??= setTimeout(() => {
        timer = undefined;
        redraw(0);
      }, REDRAW_MS);
    });
    redraw(0);
    return () => {
      unsubscribe();
      clearTimeout(timer);
    };
  }, [source]);
}
