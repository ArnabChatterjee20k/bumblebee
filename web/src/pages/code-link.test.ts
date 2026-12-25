import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  awaitFirstCode,
  awaitFirstCodeUsed,
  awaitHandedOver,
  claimFirstCode,
  forgetOldCode,
  handOver,
} from "./code-link";

const MINUTE = 60_000;
let kept: Map<string, string>;
let page: EventTarget;
let shown: EventTarget;

/** All tabs share the storage. The browser tells the others of a change, here all of them. */
function tell(oldValue: string | null, newValue: string | null): void {
  const event = Object.assign(new Event("storage"), {
    key: "bumblebee.code",
    oldValue,
    newValue,
  });
  page.dispatchEvent(event);
}

beforeEach(() => {
  vi.useFakeTimers();
  kept = new Map();
  page = new EventTarget();
  shown = new EventTarget();
  vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
  vi.stubGlobal("removeEventListener", page.removeEventListener.bind(page));
  vi.stubGlobal("dispatchEvent", page.dispatchEvent.bind(page));
  vi.stubGlobal("document", shown);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => {
      const old = kept.get(key) ?? null;
      kept.delete(key);
      if (old !== null) tell(old, null);
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("a waiting tab that was asleep takes the code when the person comes back to it", () => {
  const [onTaken, onCode] = [vi.fn(), vi.fn()];
  handOver("abc", onTaken);
  expect(onTaken).not.toHaveBeenCalled();
  vi.advanceTimersByTime(MINUTE);
  // Asleep until now, it heard nothing of the change.
  awaitHandedOver((code) => code === "abc", onCode);
  shown.dispatchEvent(new Event("visibilitychange"));
  expect(onCode).toHaveBeenCalledExactlyOnceWith("abc");
  expect(onTaken).toHaveBeenCalledOnce();
  expect(kept.size).toBe(0);
});

test("a waiting tab finds a code that it did not hear of, until it stops waiting", () => {
  const onCode = vi.fn();
  const stop = awaitHandedOver(() => true, onCode);
  const leave = (code: string) => kept.set("bumblebee.code", `${Date.now()} ${code}`);
  leave("abc");
  vi.advanceTimersByTime(1000);
  expect(onCode).toHaveBeenCalledExactlyOnceWith("abc");
  stop();
  leave("def");
  vi.advanceTimersByTime(5000);
  expect(onCode).toHaveBeenCalledOnce();
});

test("a code that nobody takes is deleted after a short time", () => {
  const onTaken = vi.fn();
  handOver("abc", onTaken);
  vi.advanceTimersByTime(3 * MINUTE);
  expect(kept.size).toBe(0);
  expect(onTaken).not.toHaveBeenCalled();
});

test("a code is deleted when the tab that passes it on is closed", () => {
  handOver("abc", () => {});
  page.dispatchEvent(new Event("pagehide"));
  expect(kept.size).toBe(0);
});

test("closing that tab leaves the newer code of another one alone", () => {
  handOver("abc", () => {});
  vi.advanceTimersByTime(1);
  const newer = new EventTarget();
  vi.stubGlobal("addEventListener", newer.addEventListener.bind(newer));
  handOver("def", () => {});
  page.dispatchEvent(new Event("pagehide"));
  expect([...kept.values()].join()).toContain("def");
});

test("an old code, left when the browser ended that tab, is refused and deleted", () => {
  const onCode = vi.fn();
  for (const read of [() => awaitHandedOver(() => true, onCode)(), forgetOldCode]) {
    handOver("abc", () => {});
    const [[key, value] = ["", ""]] = kept;
    const later = Date.now() + 3 * MINUTE;
    vi.clearAllTimers(); // it no longer runs
    vi.setSystemTime(later);
    kept.set(key, value);
    read();
    expect(kept.size).toBe(0);
  }
  kept.set("bumblebee.code", "abc"); // without a time
  awaitHandedOver(() => true, onCode);
  expect(kept.size).toBe(0);
  expect(onCode).not.toHaveBeenCalled();
});

test("a first code stays for every tab with a transfer until one of them uses it", () => {
  const [onTaken, onCode, onUsed] = [vi.fn(), vi.fn(), vi.fn()];
  handOver("abc", onTaken);
  awaitFirstCode(onCode);
  vi.advanceTimersByTime(5000);
  // Asked once, also when the person said no.
  expect(onCode).toHaveBeenCalledOnce();
  const [code, left] = onCode.mock.calls[0] ?? [];
  expect(code).toBe("abc");
  expect(onTaken).not.toHaveBeenCalled();
  awaitFirstCodeUsed(left, onUsed);
  expect(onUsed).not.toHaveBeenCalled();
  claimFirstCode(left);
  expect(onTaken).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1000);
  expect(onUsed).toHaveBeenCalled();
});
