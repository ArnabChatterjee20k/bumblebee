import { afterEach, expect, test, vi } from "vitest";
import { withOwnAddress } from "./own-address";

afterEach(() => vi.unstubAllGlobals());

/** A browser where the person answers like this when asked for the camera. */
function browser(state: string, answer: "allow" | "refuse") {
  const track = { stop: vi.fn() };
  const getUserMedia = vi.fn(async () => {
    if (answer === "refuse") throw new DOMException("", "NotAllowedError");
    return { getTracks: () => [track] };
  });
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia },
    permissions: { query: async () => ({ state }) },
  });
  return { getUserMedia, track };
}

test("the camera is on until the addresses are known", async () => {
  const { track } = browser("prompt", "allow");
  const onAsk = vi.fn();
  await withOwnAddress(async (isHidden) => {
    expect(isHidden).toBe(false);
    expect(track.stop).not.toHaveBeenCalled();
  }, onAsk);
  expect(onAsk).toHaveBeenCalledOnce();
  expect(track.stop).toHaveBeenCalledOnce();
});

test("nobody is asked again", async () => {
  const { getUserMedia } = browser("granted", "allow");
  expect(await withOwnAddress(async (isHidden) => isHidden)).toBe(false);
  expect(getUserMedia).not.toHaveBeenCalled();
});

test("without the camera it goes on, and knows that the addresses are hidden", async () => {
  browser("prompt", "refuse");
  expect(await withOwnAddress(async (isHidden) => isHidden)).toBe(true);
});

test("on plain http nobody can be asked", async () => {
  vi.stubGlobal("navigator", {});
  const onAsk = vi.fn();
  expect(await withOwnAddress(async (isHidden) => isHidden, onAsk)).toBe(false);
  expect(onAsk).not.toHaveBeenCalled();
});
