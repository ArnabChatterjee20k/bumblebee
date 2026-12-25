import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { renderSVG } from "uqr";
import { getInfo, type Settings } from "./api";
import { onComputer } from "./device-name";
import type { Direct, PairingCode, Peer } from "./direct";
import { Scanner } from "./pages/scanner";
import type { Session } from "./session";
import { ownName } from "./targets";
import { errorText, FieldForm, StepTitle } from "./ui";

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

const SCAN = "Scan this with the other device’s camera. Both need to be on the same Wi-Fi.";

interface CodeProps {
  session: Session | null;
  direct: Direct;
  settings: Settings | null;
  settingsProblem: string | null;
}

/** What another device needs to open this page. */
export function CodeForOther(
  props: CodeProps & {
    /** Someone used this very code. */
    onUsed: (peer: Peer) => void;
  },
) {
  const { session, direct, settings, settingsProblem } = props;
  if (!session) return <PairingInvite direct={direct} onUsed={props.onUsed} />;
  if (!session.state?.me.owner) return <GuestInvite computer={session.state?.computer ?? ""} />;
  if (settings) return <OwnerInvite settings={settings} />;
  return (
    <p role="status">
      {settingsProblem
        ? `${settingsProblem} Then close this and try again.`
        : "Getting the address…"}
    </p>
  );
}

function OwnerInvite({ settings }: { settings: Settings }) {
  const origins = settings.urls.map((url) => new URL(url).origin);
  return (
    <div class="invite">
      <p>{SCAN}</p>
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
      <p>{SCAN}</p>
      <LinkQr link={location.origin} />
      <p>Or open this address in its browser:</p>
      <p class="address">{location.origin}</p>
      <p>If it asks for a PIN, look at the window where bumblebee runs on {computer}.</p>
    </div>
  );
}

function PairingInvite({ direct, onUsed }: { direct: Direct; onUsed: (peer: Peer) => void }) {
  const [invite, setInvite] = useState<PairingCode | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const create = useCallback(() => {
    setProblem(null);
    setInvite(null);
    direct.createCode().then(setInvite, (error) => setProblem(errorText(error)));
  }, [direct]);
  useEffect(create, [create]);
  const isUsed = useRef(false);
  const [guest] = invite?.usedBy() ?? [];
  useEffect(() => {
    if (!guest || isUsed.current) return;
    isUsed.current = true;
    onUsed(guest);
  }, [guest]);
  return (
    <div class="invite">
      {onComputer() ? (
        <p>
          There is no code to scan, because this page is open at {location.host}, which only works
          on this computer. Open it at this computer’s network address to get one.
        </p>
      ) : (
        <>
          <p>{SCAN}</p>
          {invite ? <LinkQr link={invite.link} /> : <div class="qr waiting" />}
        </>
      )}
      <p>
        Or open {onComputer() ? "this computer’s network address" : location.host} there, tap
        “Receive” and type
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
    </div>
  );
}

/** Tells who connected to the computer since the code was shown. */
export function useNewcomer(session: Session | null, isShowing: boolean) {
  const before = useRef<Set<string> | null>(null);
  const [needsPin, setNeedsPin] = useState(false);
  const devices = session?.state?.devices ?? [];
  if (!isShowing) before.current = null;
  else before.current ??= new Set(devices.map(({ id }) => id));
  useEffect(() => {
    if (!session || !isShowing) return;
    setNeedsPin(false);
    getInfo().then(
      ({ pinRequired }) => setNeedsPin(pinRequired),
      () => {},
    );
  }, [session, isShowing]);
  const newcomer = devices.find(({ id, online }) => online && before.current?.has(id) === false);
  /** Without a PIN it can be anyone who opened the page. */
  return newcomer && { ...newcomer, isInvited: needsPin };
}

const canScan = () => isSecureContext && navigator.mediaDevices !== undefined;

/** Everything that this device can do so that files come here. */
export function Receive(props: CodeProps & { name: string; othersAreHere: boolean }) {
  const { session, direct, name } = props;
  const state = session?.state ?? null;
  const [showsCode, setShowsCode] = useState(false);
  const [connected, setConnected] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const isHost = state?.me.owner === true && onComputer();
  const scanned = (text: string) => {
    const link = pairingLink(text, location.origin);
    if (!link) return setProblem("This is another code. Scan the one that the other device shows.");
    setProblem(null);
    direct.useLink(link).catch((error) => setProblem(errorText(error)));
  };
  // Nobody can send from a device that doesn't have this page yet.
  const isCodeFirst = isHost && !props.othersAreHere;
  const code = (
    <CodeForOther
      {...props}
      onUsed={(peer) => {
        setConnected(peer.name);
        setShowsCode(false); // it works once
      }}
    />
  );
  return (
    <div class="invite">
      <StepTitle>
        {isCodeFirst ? "Open this page on the other device" : "Ready for files"}
      </StepTitle>
      {isCodeFirst && code}
      {connected !== null && (
        <p class="untrusted" role="status">
          Connected to <strong>{connected}</strong>.
        </p>
      )}
      <p class="untrusted">
        {isCodeFirst ? "Then tap" : "On the other device, tap"} “Send” there, choose the files, and
        then <strong>{isHost ? state?.computer : state ? ownName(state) : name}</strong>.
      </p>
      <p class="untrusted hint">
        {isHost
          ? `They are saved in “${state?.saveFolder}”.`
          : "They show up here. Keep this page open."}
      </p>
      {!session && (
        <>
          <hr />
          {canScan() && (
            <>
              <p>Does it show a code? Hold it in front of this camera.</p>
              <Scanner onText={scanned} />
              <p class="error" role="alert">
                {problem}
              </p>
            </>
          )}
          <FieldForm
            label="Code from the other device"
            hint={canScan() ? undefined : "Or scan its QR code with this device’s camera app."}
            action="Connect"
            done="Connected. The files show up here."
            numeric
            maxLength={7}
            onSubmit={(typed) => direct.useCode(typed.replace(/\s/g, ""))}
          />
        </>
      )}
      {!isCodeFirst && (
        <>
          <hr />
          {showsCode ? (
            code
          ) : (
            <button type="button" class="button" onClick={() => setShowsCode(true)}>
              Show a code for the other device
            </button>
          )}
        </>
      )}
    </div>
  );
}

/** The secret in a link to this page. Another server's page would know nothing of it. */
export function pairingLink(text: string, origin: string): string | null {
  const start = `${origin}/#pair=`;
  return text.startsWith(start) ? text.slice(start.length) : null;
}
