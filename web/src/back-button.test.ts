import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { closeOnBack, skipClosedWindows } from "./back-button";

/** The browser's history: going back takes a moment, and then the page is told. */
let entries: unknown[];
const back = async () => {
  await new Promise((resolve) => setTimeout(resolve, 5));
  entries.pop();
  dispatchEvent(new Event("popstate"));
};

beforeEach(() => {
  entries = [null];
  vi.stubGlobal("location", { hash: "" });
  const page = new EventTarget();
  vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
  vi.stubGlobal("removeEventListener", page.removeEventListener.bind(page));
  vi.stubGlobal("dispatchEvent", page.dispatchEvent.bind(page));
  vi.stubGlobal("history", {
    get state() {
      return entries.at(-1);
    },
    pushState: (entry: unknown) => entries.push(entry),
    back,
  });
});

afterEach(() => vi.unstubAllGlobals());

const pushed = () => vi.waitFor(() => expect(entries).toHaveLength(2));

test("back closes the window and nothing else", async () => {
  const close = vi.fn();
  const undo = closeOnBack(close);
  await pushed();
  await back();
  expect(close).toHaveBeenCalledOnce();
  undo();
  expect(entries).toEqual([null]);
});

test("the link of a code opened in the same tab leaves the window open that waits for it", async () => {
  const close = vi.fn();
  const undo = closeOnBack(close);
  await pushed();
  vi.stubGlobal("location", { hash: "#c=abc" });
  dispatchEvent(new Event("popstate"));
  expect(close).not.toHaveBeenCalled();
  vi.stubGlobal("location", { hash: "" });
  undo();
  await vi.waitFor(() => expect(entries).toEqual([null]));
});

test("a window opened right after another one was closed stays open", async () => {
  const [first, second] = [vi.fn(), vi.fn()];
  const undo = closeOnBack(first);
  await pushed();
  undo();
  const undoSecond = closeOnBack(second);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(entries).toHaveLength(2);
  expect(first).not.toHaveBeenCalled();
  expect(second).not.toHaveBeenCalled();
  undoSecond();
  await vi.waitFor(() => expect(entries).toHaveLength(1));
});

test("the entry of a window that is closed is left again", async () => {
  entries.push({ window: true });
  skipClosedWindows();
  await vi.waitFor(() => expect(entries).toEqual([null]));
});
