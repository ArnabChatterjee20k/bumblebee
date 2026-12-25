let isWindowOpen = false;
/** Settles once the browser has gone back an entry, after this page asked for it. */
let returned: Promise<void> = Promise.resolve();

function goBack(): void {
  returned = new Promise((resolve) => {
    addEventListener("popstate", () => resolve(), { once: true });
  });
  history.back();
}

/** Makes the browser's Back button close a window instead of leaving the page. Returns what undoes it. */
export function closeOnBack(close: () => void): () => void {
  let isOpen = true;
  let hasEntry = false;
  const onBack = () => {
    // Not Back, but the link of a code for this window: see src/pages.
    if (location.hash.startsWith("#c=")) return;
    removeEventListener("popstate", onBack);
    hasEntry = false;
    isWindowOpen = false;
    close();
  };
  void returned.then(() => {
    if (!isOpen) return;
    history.pushState({ window: true }, "");
    hasEntry = true;
    isWindowOpen = true;
    addEventListener("popstate", onBack);
  });
  return () => {
    isOpen = false;
    if (!hasEntry) return;
    removeEventListener("popstate", onBack);
    isWindowOpen = false;
    goBack();
  };
}

/** After a reload or Forward, the entry of a window that is closed would make Back do nothing. */
export function skipClosedWindows(): void {
  const skip = () => {
    if (history.state?.window && !isWindowOpen) goBack();
  };
  skip();
  addEventListener("popstate", skip);
}
