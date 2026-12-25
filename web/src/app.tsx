import { useCallback, useEffect, useState } from "preact/hooks";
import { type AddressLink, takeAddressLink } from "./address-link";
import { ApiError, type Credentials, getInfo, type Info } from "./api";
import { cleanName, loadName, saveName } from "./device-name";
import { createDirect } from "./direct";
import { Home } from "./home";
import { useChanges } from "./observable";
import { Pairing } from "./pairing";
import { Session } from "./session";
import { errorText } from "./ui";
import type { Upload } from "./upload";

const RETRY_MS = 2000;

export function App() {
  const [info, setInfo] = useState<Info | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const load = () =>
      getInfo().then(setInfo, (error) => {
        setProblem(errorText(error));
        timer = setTimeout(load, RETRY_MS);
      });
    void load();
    return () => clearTimeout(timer);
  }, []);
  if (!info) return <Splash text={problem} />;
  return info.mode === "server" ? (
    <ServerApp info={info} />
  ) : (
    <IntroducerApp version={info.version} />
  );
}

const Splash = ({ text }: { text: string | null }) => (
  <main class="splash">
    <img src={`${import.meta.env.BASE_URL}icon.svg`} alt="bumblebee" />
    <p class="splash-text" role="status">
      {text}
    </p>
  </main>
);

const useDirect = (computer?: string) =>
  useState(() => createDirect({ name: loadName(computer) }))[0];

/** Handles the link this page was opened with, also when a new one is opened in the same tab. */
function useAddressLink(open: (link: AddressLink) => void): void {
  useEffect(() => {
    const check = () => {
      const link = takeAddressLink();
      if (link) open(link);
    };
    check();
    addEventListener("hashchange", check);
    return () => removeEventListener("hashchange", check);
  }, [open]);
}

function ServerApp({ info }: { info: Info }) {
  const [session] = useState(() => new Session());
  const direct = useDirect(info.name);
  const [{ pinRequired, knownAs }, setLatest] = useState(info);
  // What to pair with once the server says it does not know us.
  const [credentials, setCredentials] = useState<Credentials | null>(info.pinRequired ? null : {});
  const [room, setRoom] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  /** What this device is called on the computer it comes from. */
  const [nameElsewhere, setNameElsewhere] = useState<string | null>(null);
  useChanges(session);
  const { state, signedOut } = session;
  const ready = state !== null && !signedOut;

  const openLink = useCallback(({ kind, secret }: AddressLink) => {
    if (kind === "pair") setRoom(secret);
    else if (kind === "name") setNameElsewhere(cleanName(secret) || null);
    else setCredentials({ [kind]: secret });
  }, []);
  useAddressLink(openLink);
  useEffect(() => session.start(), []);

  useEffect(() => {
    if (!credentials || !(signedOut || ready)) return;
    // Used once and not kept, or a device that is forgotten later would connect again by itself.
    setCredentials(null);
    const hasLink = Boolean(credentials.join || credentials.owner);
    if (ready && !hasLink) return;
    // Also when already connected: the owner link upgrades this device, and the computer may have
    // forgotten it without this page knowing yet.
    session.pair(state?.me.name ?? knownAs ?? loadName(), credentials).then(
      () => setProblem(null),
      (error) => {
        const isRefused = error instanceof ApiError && error.status === 403;
        const linkFailed = "This link no longer works. Enter the PIN instead.";
        if (session.signedOut) setProblem(hasLink && isRefused ? linkFailed : errorText(error));
      },
    );
  }, [credentials, signedOut, ready]);

  useEffect(() => {
    if (signedOut) {
      direct.stop();
      getInfo().then(setLatest, () => {});
    }
    if (ready) direct.start();
  }, [ready, signedOut]);

  useEffect(() => {
    if (ready) direct.setName(state.me.name);
  }, [ready, state?.me.name]);

  useEffect(() => {
    if (!ready || !room) return;
    setRoom(null);
    direct.useLink(room).catch(() => {}); // A damaged link; the page works without it.
  }, [ready, room]);

  if (signedOut && !credentials) {
    return (
      <Pairing
        key={`${problem} ${knownAs} ${nameElsewhere}`}
        computer={info.name}
        pinRequired={pinRequired}
        name={knownAs ?? nameElsewhere ?? loadName()}
        problem={problem}
        notice={knownAs || state ? againText(info.name, session.uploads, knownAs !== null) : null}
        onPair={async (name, typed) => {
          await session.pair(name, typed);
          // Who is known here keeps its name, and is offered the other one afterwards.
          if (!knownAs) setNameElsewhere(null);
        }}
      />
    );
  }
  if (!ready) return <Splash text={session.reachable ? null : `Looking for ${info.name}…`} />;
  return (
    <Home
      session={session}
      direct={direct}
      name={state.me.name}
      version={info.version}
      onRename={(name) => session.rename(name)}
      nameNote={
        // Only after a tap: anyone can make a link with a name in it.
        nameElsewhere &&
        nameElsewhere !== state.me.name && (
          <NameElsewhere
            name={nameElsewhere}
            onUse={() => session.rename(nameElsewhere)}
            onClose={() => setNameElsewhere(null)}
          />
        )
      }
    />
  );
}

/** Why a device that was connected has to connect again, and what happens then. */
function againText(computer: string, uploads: Upload[], onlyPinMissing: boolean): string {
  const waiting = uploads.filter(({ status }) => status !== "done" && status !== "cancelled");
  const [first] = waiting;
  const what = waiting.length === 1 && first ? `“${first.label}”` : "sending";
  // What the person paused stays paused, but it is there again.
  const goesOn = waiting.some(({ waitsForSession }) => waitsForSession);
  const next = goesOn ? `and ${what} goes on` : `to go on with ${what}`;
  if (onlyPinMissing) {
    const then = waiting.length > 0 ? next : "to go on as before";
    return `${computer} asks for a PIN now. Enter it once ${then}.`;
  }
  return `You were disconnected from ${computer}. Connect again${waiting.length > 0 ? ` ${next}` : ""}.`;
}

function NameElsewhere(props: { name: string; onUse: () => Promise<void>; onClose: () => void }) {
  const [problem, setProblem] = useState<string | null>(null);
  const use = () => props.onUse().then(props.onClose, (error) => setProblem(errorText(error)));
  return (
    <div class="name-note">
      <p class="untrusted">
        On the other computer it is called <strong>{props.name}</strong>. Use that name here too?
      </p>
      <div class="actions">
        <button type="button" class="button" onClick={use}>
          Use it
        </button>
        <button type="button" class="button quiet" onClick={props.onClose}>
          No
        </button>
      </div>
      {problem && (
        <p class="error" role="alert">
          {problem}
        </p>
      )}
    </div>
  );
}

function IntroducerApp({ version }: { version: string }) {
  const direct = useDirect();
  const [name, setName] = useState(loadName);
  const openLink = useCallback(({ kind, secret }: AddressLink) => {
    if (kind === "pair") direct.useLink(secret).catch(() => {}); // As above.
  }, []);
  useEffect(() => {
    direct.start();
    return () => direct.stop();
  }, []);
  useAddressLink(openLink);
  return (
    <Home
      session={null}
      direct={direct}
      name={name}
      version={version}
      onRename={async (changed) => {
        saveName(changed);
        direct.setName(changed);
        setName(changed);
      }}
    />
  );
}
