import { useState } from "preact/hooks";
import { linkWithName } from "./address-link";
import type { ServerState } from "./api";
import { computerAddress } from "./computer-address";
import { Dialog, FieldForm } from "./ui";

const OPENED =
  "Opened in a new tab. If nothing answers there, come back here and check the address.";

/** Any computer that runs bumblebee can pass files on. Choosing one opens its page. */
export function ChooseComputer(props: {
  current: string;
  /** What this device is called, so that it keeps its name there. */
  ownName: string;
  nearby: ServerState["nearby"];
  onClose: () => void;
}) {
  const [opened, setOpened] = useState<string | null>(null);
  // Names and addresses are whatever other machines on the network announce.
  const others = props.nearby.flatMap(({ name, url }) => {
    const address = computerAddress(url);
    return address && address !== location.origin ? [{ name, address }] : [];
  });
  return (
    <Dialog title="Choose a computer" onClose={props.onClose}>
      <p>
        Files go through this computer. The other device has to be connected to the same one. A new
        computer asks for its PIN once.
      </p>
      <ul class="rows computers">
        <li aria-label={props.current}>
          <span class="untrusted">
            <strong>{props.current}</strong>
          </span>
          <span>In use</span>
        </li>
        {others.map(({ name, address }) => (
          <li key={address} aria-label={name}>
            <span class="untrusted">
              <strong>{name}</strong>
              <small>{new URL(address).host}</small>
            </span>
            <a
              class="button"
              href={linkWithName(address, props.ownName)}
              target="_blank"
              rel="noopener"
              onClick={() => setOpened(name)}
              aria-label={`Use ${name}`}
            >
              Use
            </a>
          </li>
        ))}
      </ul>
      <p class="hint untrusted" role="status">
        {opened &&
          `${opened} opened in a new tab. If nothing answers there, bumblebee no longer runs on it.`}
      </p>
      {others.length === 0 && (
        <p class="hint">
          No other computer found on this network. To add one, run <code>bumblebee serve</code> on
          it.
        </p>
      )}
      <section>
        <FieldForm
          label="Or type its address"
          hint="It’s shown where bumblebee runs, like 192.168.1.5:7878."
          action="Open"
          done={OPENED}
          maxLength={260}
          onSubmit={(text) => {
            const address = computerAddress(text);
            if (!address)
              throw new Error("That is not an address. It looks like 192.168.1.5:7878.");
            if (address === location.origin)
              throw new Error("You are using this computer already.");
            // The page can't find out if someone answers there, so this one stays open.
            window.open(linkWithName(address, props.ownName), "_blank", "noopener");
          }}
        />
      </section>
    </Dialog>
  );
}
