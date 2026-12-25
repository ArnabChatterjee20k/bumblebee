import { useEffect, useState } from "preact/hooks";
import { describeTries } from "./direct/connection-log";
import { useCopy } from "./ui";

const REFRESH_EVERY = 2000;

/** For a person who tells us that connecting failed. Also readable on a photo of the screen. */
export function ConnectionDetails() {
  const [isOpen, setOpen] = useState(false);
  const [text, setText] = useState("");
  const { copy, copied } = useCopy(text);
  useEffect(() => {
    if (!isOpen) return;
    const refresh = () => void describeTries().then(setText);
    refresh();
    const timer = setInterval(refresh, REFRESH_EVERY);
    return () => clearInterval(timer);
  }, [isOpen]);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Details for a problem report</summary>
      <pre class="report">{text}</pre>
      <p>
        Add these from both devices, or a photo of them. They have no names, codes or whole
        addresses, and stay on this device until you copy them.
      </p>
      <div class="actions">
        <button type="button" class="button" onClick={copy}>
          Copy details
        </button>
      </div>
      <p class="hint" role="status">
        {copied}
      </p>
    </details>
  );
}
