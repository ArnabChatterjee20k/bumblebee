import type { Page } from "@playwright/test";

declare global {
  interface Window {
    /** Bytes of files this page has put on direct connections. */
    sentDirectly: number;
    /** The same, since the page connected the last time. */
    sentSinceConnected: number;
    /** From this many bytes on, direct connections stand still. */
    directLimit: number;
    letDirectGoOn: () => void;
    /** Whether the page named who gets the files when the person began to choose them. */
    wasNamed: boolean | undefined;
  }
}

/** How the page learns that it is not connected yet, or that a PIN was wrong. */
const EXPECTED =
  /Failed to load resource: .* status of (401|403)|WebSocket .* HTTP Authentication failed/;
/** What browsers write themselves when the network or the server is gone, or can't save. */
const CONNECTION_LOST =
  /Failed to load resource: (net::|.* status of 50[03])|WebSocket connection to/;
const CONNECTION_LOST_IN_FIREFOX =
  /connection to ws:.* was interrupted|can’t establish a connection to the server at ws:|WebRTC: ICE failed/;

/** Which request failed, which the text of the browser doesn't say. Without what may be secret. */
function pathOf(url: string): string {
  return URL.canParse(url) ? ` (${new URL(url).pathname})` : "";
}

/** Collects everything that must not happen on any page. */
export async function watchPage(
  page: Page,
  connectionLossExpected: boolean,
  problems: string[],
): Promise<void> {
  page.on("pageerror", (error) => problems.push(`Page error: ${error.stack ?? error.message}`));
  const lost = [CONNECTION_LOST, CONNECTION_LOST_IN_FIREFOX];
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (EXPECTED.test(text)) return;
    if (connectionLossExpected && lost.some((known) => known.test(text))) return;
    problems.push(`Console error: ${text}${pathOf(message.location().url)}`);
  });
  await page.addInitScript(controlDirectBytes);
  await page.addInitScript(scrollAtOnce);
  await page.addInitScript(reportSidewaysScrolling);
  // A click that is not taken makes Playwright scroll the page, which no finger would do.
  // Several cards can be settling at once; the first one is gone only when all are.
  await page.addLocatorHandler(page.locator(".settling").first(), async () => {});
}

// The functions below run in the page.

/** A stalled network at an exact place, however fast or busy this computer is. */
function controlDirectBytes(): void {
  if (location.href === "about:blank" && parent !== window) {
    // In Chrome the page makes its connections in empty frames. They count for the page.
    const { RTCDataChannel: ofPage } = parent as unknown as typeof globalThis;
    RTCDataChannel.prototype.send = ofPage.prototype.send;
    return;
  }
  window.sentDirectly = 0;
  window.sentSinceConnected = 0;
  const connected = new Set<RTCDataChannel>();
  window.directLimit = Number.POSITIVE_INFINITY;
  const { send } = RTCDataChannel.prototype;
  const waiting: { channel: RTCDataChannel; data: never }[] = [];
  RTCDataChannel.prototype.send = function (this: RTCDataChannel, data: never) {
    const length = (data as ArrayBufferView).byteLength ?? 0;
    if (length > 0 && !connected.has(this)) {
      if ([...connected].every(({ readyState }) => readyState !== "open")) {
        connected.clear();
        window.sentSinceConnected = 0;
      }
      connected.add(this);
    }
    window.sentDirectly += length;
    window.sentSinceConnected += length;
    const passes = waiting.length === 0 && window.sentDirectly <= window.directLimit;
    if (typeof data === "string" || passes) send.call(this, data);
    else waiting.push({ channel: this, data });
  } as typeof send;
  const goOn = () => {
    for (let next = waiting[0]; next; next = waiting[0]) {
      const { channel, data } = next;
      // Browsers close a channel that is given too much at once.
      if (channel.readyState === "open" && channel.bufferedAmount > 4_000_000)
        return void setTimeout(goOn, 5);
      if (channel.readyState === "open") send.call(channel, data);
      waiting.shift();
    }
  };
  window.letDirectGoOn = () => {
    window.directLimit = Number.POSITIVE_INFINITY;
    goOn();
  };
}

/** Looks after every change, because the widest moment is rarely the last one. */
function reportSidewaysScrolling(): void {
  const reported = new Set<string>();
  let planned = false;
  const look = () => {
    planned = false;
    for (const area of [document.documentElement, ...document.querySelectorAll("dialog[open]")]) {
      if (area.scrollWidth <= area.clientWidth) continue;
      const right = area.getBoundingClientRect().left + area.clientWidth;
      const wide = [...area.querySelectorAll("*")].filter(
        (element) => element.getBoundingClientRect().right > right + 0.5,
      );
      const what = wide.map((element) => `${element.tagName}.${element.className}`).join(", ");
      if (reported.has(what)) continue;
      reported.add(what);
      console.error(`Wider than the screen (${area.scrollWidth} > ${area.clientWidth}): ${what}`);
    }
  };
  new MutationObserver(() => {
    if (planned) return;
    planned = true;
    requestAnimationFrame(look);
  }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
}

/**
 * Playwright scrolls before it clicks again on something that did not take a click yet. Smoothly,
 * the button would still be moving, and the click would end next to it.
 */
function scrollAtOnce(): void {
  addEventListener("DOMContentLoaded", () => {
    document.documentElement.style.scrollBehavior = "auto";
  });
}
