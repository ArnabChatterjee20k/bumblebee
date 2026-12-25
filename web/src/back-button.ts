let isWindowOpen = false;
let isReturning = false;
/** A link with a code was opened in this tab: see src/pages. */
const hasCode = () => location.hash.startsWith("#c=");
/** Settles once the browser has gone back, after this page asked for it. */
let returned: Promise<void> = Promise.resolve();

/** Leaves the entry of a window, and then those of closed ones that a link had covered. */
function goBack(): void {
  isReturning = true;
  returned = new Promise((resolve) => {
    const arrived = () => {
      // A window that opens now would be closed by a step back that is still to come.
      if (history.state?.window) return history.back();
      removeEventListener("popstate", arrived);
      isReturning = false;
      resolve();
    };
    addEventListener("popstate", arrived);
  });
  history.back();
}

/** Makes the browser's Back button close a window instead of leaving the page. Returns what undoes it. */
export function closeOnBack(close: () => void): () => void {
  let isOpen = true;
  let hasEntry = false;
  const onBack = () => {
    // Not Back, but the link of a code for this window.
    if (hasCode()) return;
    removeEventListener("popstate", onBack);
    hasEntry = false;
    isWindowOpen = false;
    close();
  };
  const open = () => {
    if (!isOpen) return;
    // Below this window's entry the code would come back with Back. The page is about to take it.
    if (hasCode()) return addEventListener("hashchange", open, { once: true });
    history.pushState({ window: true }, "");
    hasEntry = true;
    isWindowOpen = true;
    addEventListener("popstate", onBack);
  };
  void returned.then(open);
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
    if (history.state?.window && !isWindowOpen && !isReturning) goBack();
  };
  skip();
  addEventListener("popstate", skip);
}
