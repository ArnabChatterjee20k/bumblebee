import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { renderSVG } from "uqr";
import type { Settings } from "./api";
import { onComputer } from "./device-name";
import type { Direct, Peer } from "./direct";
import { knownDevices } from "./known-devices";
import type { Session } from "./session";
import { Dialog, errorText, FieldForm } from "./ui";

const Qr = ({ svg }: { svg: string }) => (
  <img
    class="qr"
    alt="QR code for the other device"
    src={`data:image/svg+xml,${encodeURIComponent(svg)}`}
  />
);

const LinkQr = ({ link }: { link: string }) => {
  const svg = useMemo(() => renderSVG(link, { border: 2 }), [link]);
  return <Qr svg={svg} />;
};

export function AddDevice(props: {
  session: Session | null;
  direct: Direct;
  settings: Settings | null;
  settingsProblem: string | null;
  onClose: () => void;
}) {
  const { session, direct, settings } = props;
  const isOwner = session?.state?.me.owner ?? false;
  return (
    <Dialog title="Add device" onClose={props.onClose}>
      {!session && <PairByCode direct={direct} />}
      {isOwner && settings && <OwnerInvite settings={settings} />}
      {isOwner && !settings && (
        <p role="status">
          {props.settingsProblem
            ? `${props.settingsProblem} Then close this and tap “Add device” again.`
            : "Getting the address…"}
        </p>
      )}
      {session && !isOwner && <GuestInvite computer={session.state?.computer ?? ""} />}
    </Dialog>
  );
}

function OwnerInvite({ settings }: { settings: Settings }) {
  const origins = settings.urls.map((url) => new URL(url).origin);
  return (
    <div class="invite">
      <p>Scan this with the other device’s camera. Both need to be on the same Wi-Fi.</p>
      <Qr svg={settings.qr} />
      <p>Or open this address in its browser:</p>
      <p class="address">{origins[0]}</p>
      {settings.pin ? (
        <p>
          and enter the PIN <strong class="pin">{settings.pin}</strong>
        </p>
      ) : (
        <p>There is no PIN, so anyone on this Wi-Fi can connect.</p>
      )}
      {origins.length > 1 && (
        <details>
          <summary>It doesn’t open?</summary>
          <p>This computer has more than one address. Try:</p>
          {origins.slice(1).map((origin) => (
            <p class="address" key={origin}>
              {origin}
            </p>
          ))}
        </details>
      )}
    </div>
  );
}

function GuestInvite({ computer }: { computer: string }) {
  // This page's own address would lead another device to itself.
  if (onComputer()) {
    return (
      <p>
        Look at the window where bumblebee runs on this computer. Scan the code there with the other
        device, or open the address shown there in its browser. Both need to be on the same Wi-Fi.
      </p>
    );
  }
  return (
    <div class="invite">
      <p>Scan this with the other device’s camera. Both need to be on the same Wi-Fi.</p>
      <LinkQr link={location.origin} />
      <p>Or open this address in its browser:</p>
      <p class="address">{location.origin}</p>
      <p>If it asks for a PIN, look at the window where bumblebee runs on {computer}.</p>
    </div>
  );
}

/** Someone who was not connected when the code was made. */
export function newlyPaired(before: Peer[], known: string[], now: Peer[]): Peer | undefined {
  return now.find(({ id, name, paired }) => {
    if (!paired) return false;
    const earlier = before.find((peer) => peer.id === id);
    // Ids change with every connection, so a device with a known name may just be back.
    return earlier ? !earlier.paired : !known.includes(name);
  });
}

function PairByCode({ direct }: { direct: Direct }) {
  const before = useRef({ peers: direct.state.peers, known: knownDevices() });
  const [connected, setConnected] = useState<string | null>(null);
  const { peers } = direct.state;
  useEffect(() => {
    const peer = newlyPaired(before.current.peers, before.current.known, peers);
    if (peer) setConnected(peer.name);
  });
  const [invite, setInvite] = useState<{ code: string; link: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const create = useCallback(() => {
    setProblem(null);
    setInvite(null);
    setConnected(null);
    before.current = { peers: direct.state.peers, known: knownDevices() };
    direct.createCode().then(setInvite, (error) => setProblem(errorText(error)));
  }, [direct]);
  useEffect(create, [create]);
  if (connected !== null) {
    return (
      <div class="invite">
        <p class="untrusted" role="status">
          Connected to <strong>{connected}</strong>. You can close this now.
        </p>
        <button type="button" class="button" onClick={create}>
          Connect another device
        </button>
      </div>
    );
  }
  return (
    <div class="invite">
      {onComputer() ? (
        <p>
          There is no code to scan, because this page is open at {location.host}, which only works
          on this computer. Open it at this computer’s network address to get one.
        </p>
      ) : (
        <>
          <p>Scan this with the other device’s camera. Both need to be on the same Wi-Fi.</p>
          {invite ? <LinkQr link={invite.link} /> : <div class="qr waiting" />}
        </>
      )}
      <p>
        Or open {onComputer() ? "this computer’s network address" : location.host} there, tap “Add
        device” and type
        <strong class="pin">{invite?.code.replace(/^(\d{3})(\d{3})$/, "$1 $2") ?? "… …"}</strong>
      </p>
      <p class="hint">The code works once, for 5 minutes.</p>
      {problem && (
        <p class="error" role="alert">
          {problem}{" "}
          <button type="button" class="button" onClick={create}>
            Try again
          </button>
        </p>
      )}
      <hr />
      <FieldForm
        label="Code from the other device"
        action="Connect"
        done="Connected. You can close this now."
        numeric
        maxLength={7}
        onSubmit={(code) => direct.useCode(code.replace(/\s/g, ""))}
      />
    </div>
  );
}
