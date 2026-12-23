/** Settles once the browser is back at the entry below a window that was closed another way. */
let returned: Promise<void> = Promise.resolve();

/** Makes the browser's Back button close a window instead of leaving the page. Returns what undoes it. */
export function closeOnBack(close: () => void): () => void {
  let isOpen = true;
  let hasEntry = false;
  const onBack = () => {
    removeEventListener("popstate", onBack);
    hasEntry = false;
    close();
  };
  void returned.then(() => {
    if (!isOpen) return;
    // After a reload the entry of a window that was open is still there.
    if (!history.state?.window) history.pushState({ window: true }, "");
    hasEntry = true;
    addEventListener("popstate", onBack);
  });
  return () => {
    isOpen = false;
    if (!hasEntry) return;
    removeEventListener("popstate", onBack);
    returned = new Promise((resolve) => {
      addEventListener("popstate", () => resolve(), { once: true });
    });
    history.back();
  };
}
