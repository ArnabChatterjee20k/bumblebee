import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import { renderSVG } from "uqr";
import type { Settings } from "./api";
import type { Direct } from "./direct";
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
  onClose: () => void;
}) {
  const { session, direct, settings } = props;
  return (
    <Dialog title="Add device" onClose={props.onClose}>
      {!session && <PairByCode direct={direct} />}
      {session && settings && <OwnerInvite settings={settings} />}
      {session && !settings && <GuestInvite computer={session.state?.computer ?? ""} />}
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

const GuestInvite = ({ computer }: { computer: string }) => (
  <div class="invite">
    <p>Scan this with the other device’s camera. Both need to be on the same Wi-Fi.</p>
    <LinkQr link={location.origin} />
    <p>Or open this address in its browser:</p>
    <p class="address">{location.origin}</p>
    <p>If it asks for a PIN, look at the window where bumblebee runs on {computer}.</p>
  </div>
);

function PairByCode({ direct }: { direct: Direct }) {
  const [invite, setInvite] = useState<{ code: string; link: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const create = useCallback(() => {
    setProblem(null);
    direct.createCode().then(setInvite, (error) => setProblem(errorText(error)));
  }, [direct]);
  useEffect(create, [create]);
  return (
    <div class="invite">
      <p>Scan this with the other device’s camera. Both need to be on the same Wi-Fi.</p>
      {invite ? <LinkQr link={invite.link} /> : <div class="qr waiting" />}
      <p>
        Or open {location.host} there, tap “Add device” and type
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
