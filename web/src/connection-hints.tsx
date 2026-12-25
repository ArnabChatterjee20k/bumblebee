import { useEffect, useState } from "preact/hooks";
import { agentData, type Blocks, findBlocks } from "./direct/blocked";
import { wasUnanswered } from "./direct/connection-log";

/** What else a person can check when the two devices heard nothing of each other. */
export function ConnectionHints() {
  const [blocks, setBlocks] = useState<Blocks | null>(null);
  useEffect(() => {
    if (wasUnanswered()) void findBlocks().then(setBlocks);
  }, []);
  return (
    <>
      {blocks?.bySite && (
        <p class="notice">
          The browser blocks this page from other devices on your network. Tap the icon next to the
          address, allow <strong>Local network</strong> there, then reload the page and try again.
        </p>
      )}
      {blocks?.byAndroid && (
        <p class="notice">
          Is one of them an Android phone? Android 17 and newer may keep the browser from other
          devices without telling this page. On each Android phone, open Settings &gt; Apps &gt;{" "}
          {isChrome() ? "Chrome" : "your browser"} &gt; Permissions &gt;{" "}
          <strong>Nearby devices</strong> and choose Allow. Then reload the page and try again. If
          it is not listed there, the reason is another one.
        </p>
      )}
    </>
  );
}

const isChrome = () => agentData()?.brands.some(({ brand }) => brand === "Google Chrome") ?? false;
