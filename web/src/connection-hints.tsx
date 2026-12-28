import { useEffect, useState } from "preact/hooks";
import { agentData, type Checks, findChecks, type Macs, type Phones } from "./direct/blocked";
import { seemApart, wasUnanswered } from "./direct/connection-log";
import { NO_ADDRESS } from "./direct/own-address";

const WHERE: Record<Phones, string> = {
  both: "On this phone and the other one",
  this: "On this phone",
  other: "On the other phone",
  none: "On that phone",
};

const WHICH_MAC: Record<Macs, string> = {
  both: "On this Mac and the other one",
  this: "On this Mac",
  other: "On the other Mac",
};

/** What else a person can check when the two devices heard nothing of each other. */
export function ConnectionHints(props: {
  /** What the page says already. */
  problem: string | null;
  /** The name of the other device, if it is known. */
  other?: string;
}) {
  const [checks, setChecks] = useState<(Checks & { areApart: boolean }) | null>(null);
  useEffect(() => {
    if (props.problem?.includes(NO_ADDRESS) || !wasUnanswered()) return;
    const areApart = seemApart();
    void findChecks(props.other ?? null).then((found) => setChecks({ ...found, areApart }));
  }, []);
  if (!checks) return null;
  const { android, mac, isSiteBlocked, areApart } = checks;
  const isHere = android === "both" || android === "this";
  return (
    <>
      {isSiteBlocked && (
        <p class="notice">
          The browser blocks this page from other devices on your network. Tap the icon next to the
          address, allow <strong>Local network</strong> there, then reload this page.
        </p>
      )}
      {areApart && (
        <p class="notice">
          If neither is on the hotspot of the other, connect both to the same Wi-Fi: they seem to be
          on different networks.
        </p>
      )}
      {mac && (
        <p class="notice">
          macOS may keep the browser from other devices without telling this page. {WHICH_MAC[mac]},
          open System Settings &gt; Privacy &amp; Security &gt; <strong>Local Network</strong>. If
          the browser is not listed there, the reason is another one. Otherwise turn on{" "}
          {mac !== "other" && isChrome() ? "Google Chrome" : "the browser"}, quit it, open it again
          and try once more.
        </p>
      )}
      {android && (
        <p class="notice">
          {android === "none" && "Is one of them an Android phone? "}
          Android 17 and newer may keep the browser from other devices without telling this page.{" "}
          {WHERE[android]}, open Settings &gt; Apps &gt;{" "}
          {isHere && isChrome() ? "Chrome" : "the browser"} &gt; Permissions &gt;{" "}
          <strong>Nearby devices</strong>. If it is not listed there, the reason is another one.
          Otherwise choose Allow, then reload this page there.
        </p>
      )}
    </>
  );
}

const isChrome = () => agentData()?.brands.some(({ brand }) => brand === "Google Chrome") ?? false;
