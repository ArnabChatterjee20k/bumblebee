import { afterEach, expect, test, vi } from "vitest";
import { forgetOldSecrets, shareSecret } from "./known-secrets";

const KEY = "bumblebee.secrets";
const HOUR = 60 * 60_000;

function store(text?: string): Map<string, string> {
  const kept = new Map(text === undefined ? [] : [[KEY, text]]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
    removeItem: (key: string) => kept.delete(key),
  });
  return kept;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("only secrets of the last day stay stored when the page starts", () => {
  vi.useFakeTimers();
  const kept = store();
  shareSecret("old", 32);
  vi.advanceTimersByTime(20 * HOUR);
  shareSecret("new", 32);
  const time = Date.now();
  vi.advanceTimersByTime(5 * HOUR);
  forgetOldSecrets();
  expect(JSON.parse(kept.get(KEY) ?? "")).toEqual([["new", time]]);
  vi.advanceTimersByTime(20 * HOUR);
  forgetOldSecrets();
  expect(kept.size).toBe(0);
});

test("what can't be read is deleted, and a browser without storage is no problem", () => {
  for (const text of ["{", "null", '[["x"]]']) {
    const kept = store(text);
    forgetOldSecrets();
    expect(kept.size).toBe(0);
  }
  vi.stubGlobal("localStorage", undefined);
  forgetOldSecrets();
});
