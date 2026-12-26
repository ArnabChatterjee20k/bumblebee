import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { loadName, saveName } from "../device-name";
import { createDirect, type DirectTransfer } from "../direct";
import { directActive, isMaybeUnneeded } from "../direct-transfers";
import { Home } from "../home";
import { useChanges } from "../observable";
import { pageVersion } from "../page-version";
import {
  awaitFirstCode,
  claimFirstCode,
  forgetOldCode,
  handOver,
  holdTransfer,
  isAnswer,
  isTransferElsewhere,
  leave,
  noteTransfer,
  takeCode,
} from "./code-link";
import { Connect } from "./connect";
import { HandIntroducer } from "./hand-introducer";
import { NewVersion } from "./new-version";

const RELEASES = "https://github.com/ArnabChatterjee20k/bumblebee/releases";

/** A code from a link. A new object every time, because the same link can be opened again. */
export interface Opened {
  code: string;
  /** Set when other tabs may ask about it too. */
  left?: string;
}

/** What this tab is there for. */
type View =
  | { is: "deciding"; opened: Opened }
  | { is: "main"; opened: Opened | null }
  /** Of a second code, to the tab that shows the first one. */
  | { is: "passing on"; opened: Opened }
  /** Another tab has a transfer, and only there it can go on. */
  | { is: "other tab"; opened: Opened };

function viewFor(code: string | null): View {
  if (code === null) return { is: "main", opened: null };
  return { is: isAnswer(code) ? "passing on" : "deciding", opened: { code } };
}

const NOTE_EVERY = 60_000;

/** The page without a server: people connect two devices with two codes. */
export function App() {
  const [view, setView] = useState(() => viewFor(takeCode()));
  const isMain = useRef(false);
  isMain.current = view.is === "main";
  const showMain = (opened: Opened | null) => setView({ is: "main", opened });
  useEffect(() => {
    forgetOldCode();
    // Also when a code is opened in a tab that has the page already.
    const check = () => {
      const code = takeCode();
      if (code === null) return;
      if (!isMain.current) setView(viewFor(code));
      else if (isAnswer(code)) leave(code);
      else showMain({ code });
    };
    addEventListener("hashchange", check);
    return () => removeEventListener("hashchange", check);
  }, []);
  useEffect(() => {
    if (view.is !== "deciding") return;
    let isOld = false;
    void isTransferElsewhere().then((isElsewhere) => {
      if (!isOld) setView({ is: isElsewhere ? "other tab" : "main", opened: view.opened });
    });
    return () => {
      isOld = true;
    };
  }, [view]);
  switch (view.is) {
    case "deciding":
      // Not empty, or too-old.js would say that the page could not start.
      return <Splash />;
    case "passing on":
      return <PassOn key={view.opened.code} code={view.opened.code} />;
    case "other tab":
      return (
        <OtherTab
          key={view.opened.code}
          code={view.opened.code}
          onHere={() => showMain(view.opened)}
        />
      );
    case "main":
      return <Main received={view.opened} onReceived={showMain} />;
  }
}

function start(name: string) {
  let introducer: HandIntroducer | undefined;
  const direct = createDirect({
    name,
    introduce: (handlers) => {
      introducer = new HandIntroducer(handlers);
      return introducer;
    },
  });
  return { direct, introducer: introducer as HandIntroducer };
}

function Main(props: {
  /** The first code of another device. */
  received: Opened | null;
  onReceived: (opened: Opened | null) => void;
}) {
  const { received, onReceived } = props;
  const [name, setName] = useState(loadName);
  const [{ direct, introducer }] = useState(() => start(name));
  const [isAgain, setAgain] = useState(false);
  useChanges(direct);
  useEffect(() => {
    direct.start();
    return () => direct.stop();
  }, []);
  const { transfers } = direct.state;
  const version = pageVersion();
  const hasTransfer = transfers.some(directActive);
  const isCutOff = transfers.every((one) => !directActive(one) || one.status === "reconnecting");
  useEffect(() => {
    if (isCutOff) return;
    noteTransfer();
    const timer = setInterval(noteTransfer, NOTE_EVERY);
    return () => clearInterval(timer);
  }, [isCutOff]);
  useEffect(() => {
    if (!hasTransfer) return;
    const release = holdTransfer();
    const stop = awaitFirstCode((code, left) => onReceived({ code, left }));
    return () => {
      stop();
      release();
    };
  }, [hasTransfer]);
  // Then the message stays: its button is how the transfer goes on.
  const isStuck = transfers.some(
    (one) =>
      (one.status === "reconnecting" && !isMaybeUnneeded(one)) ||
      (one.status === "paused" && introducer.hasLeft(one.peer.id)),
  );
  // Its card says enough, and connects again too.
  const unneeded = transfers.filter(isMaybeUnneeded).map(({ peer }) => peer.id);
  useLayoutEffect(() => {
    if (unneeded.length > 0) introducer.confirmLost(unneeded);
  }, [unneeded.join()]);
  const isNeeded = transfers.some((one) => directActive(one) && !isMaybeUnneeded(one));
  const lost = isStuck ? introducer.lost : introducer.newlyLost;
  return (
    <>
      {lost.length > 0 && (
        <p class="banner" role="alert">
          The connection to <span class="untrusted">{lost.join(", ")}</span> ended. What has arrived
          is kept.{" "}
          {isNeeded ? "To go on, connect the devices again." : "Tap Send or Receive to connect."}
          <span class="banner-buttons">
            {isNeeded && (
              <button type="button" class="button" onClick={() => setAgain(true)}>
                Connect again
              </button>
            )}
            {!isStuck && (
              <button
                type="button"
                class="button"
                onClick={() => {
                  introducer.confirmLost();
                  focusPage();
                }}
              >
                Got it
              </button>
            )}
          </span>
        </p>
      )}
      <Home
        session={null}
        direct={direct}
        name={name}
        version={version && `of ${version}`}
        onRename={async (changed) => {
          saveName(changed);
          direct.setName(changed);
          setName(changed);
        }}
        byHand={{
          ownMarks: introducer.ownMarks,
          wanted: received ? "receive" : isAgain ? "again" : null,
          codes: (wants) => (
            <Connect
              key={wants.purpose.is}
              {...wants}
              introducer={introducer}
              received={wants.purpose.is === "receive" ? received : null}
              begins={
                wants.purpose.is === "send" ||
                (wants.purpose.is === "again" &&
                  transfers.some((one) => directActive(one) && one.direction === "send"))
              }
              unfinished={describe(transfers.filter(directActive))}
              isMaybeUnneeded={hasTransfer && !isNeeded}
            />
          ),
          onClose: () => {
            setAgain(false);
            onReceived(null);
          },
        }}
      />
      {/* A reload would end these. */}
      {transfers.length === 0 && direct.state.peers.length === 0 && <NewVersion />}
      <About />
    </>
  );
}

/** The button that had the focus is gone. Without this, the keyboard would start at the top again. */
function focusPage(): void {
  const main = document.querySelector("main");
  if (!main) return;
  main.tabIndex = -1;
  main.focus({ preventScroll: true });
}

/** Two tabs may ask the same question, and only this tells them apart. */
function describe([first, ...others]: DirectTransfer[]): string | null {
  if (!first) return null;
  const { label, direction, peer } = first;
  const more = others.length > 0 ? `, and ${others.length} more` : "";
  return `${label} ${direction === "send" ? "to" : "from"} ${peer.name}${more}`;
}

const About = () => (
  <footer class="about">
    <h2>bumblebee without installing it</h2>
    <ul>
      <li>
        Files go straight from one device to the other over your Wi-Fi, encrypted. No server sees
        them. GitHub only delivers this page.
      </li>
      <li>
        Both devices have to be on the same Wi-Fi, or one on the hotspot of the other. Keep this
        page open on both until everything has arrived.
      </li>
      <li>
        After a lost connection, connect the devices again and it goes on. After a reload, also
        choose the same files again. What has arrived is kept.
      </li>
    </ul>
    <p>
      To send to a computer that saves everything in a folder by itself, and for transfers that go
      on by themselves after a break,{" "}
      <a href={RELEASES} rel="noreferrer">
        install bumblebee on that computer
      </a>
      .
    </p>
    <p>
      <a href={`${import.meta.env.BASE_URL}licences.json`}>Libraries in this page</a>
    </p>
  </footer>
);

/** Opened by the camera app, while another tab has a transfer that may wait for this connection. */
function OtherTab({ code, onHere }: { code: string; onHere: () => void }) {
  const [isTaken, setTaken] = useState(false);
  useEffect(() => handOver(code, () => setTaken(true)), [code]);
  return (
    <Splash>
      <div class="splash-text pass-on">
        <p role="status">
          bumblebee is open in another tab here, with a transfer that isn’t finished. To go on with
          it by itself, go back to that tab and tap Connect there.
          {!isTaken && " Keep this tab open until then."}
        </p>
        <button
          type="button"
          class="button primary"
          onClick={() => {
            claimFirstCode(); // so that the other tab doesn't ask any more
            onHere();
          }}
        >
          Connect here
        </button>
        <p class="hint">
          For other files, or when you can’t find that tab. What has arrived there is not lost: when
          the same files are sent again, you accept them here, and only the rest is sent.
        </p>
      </div>
    </Splash>
  );
}

const PATIENCE_MS = 3000;

/** Opened by the camera app of the device that began. The tab that waits for the code is another one. */
function PassOn({ code }: { code: string }) {
  const [state, setState] = useState<"passing" | "taken" | "waiting">("passing");
  useEffect(() => {
    const timer = setTimeout(
      () => setState((now) => (now === "passing" ? "waiting" : now)),
      PATIENCE_MS,
    );
    const stop = handOver(code, () => setState("taken"));
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [code]);
  return (
    <Splash>
      <div class="splash-text pass-on" role="status">
        {state === "taken" ? (
          <p>Done. Close this tab and go back to the one where you began.</p>
        ) : (
          <p>
            Keep this tab open, and go back to the one where you began. It takes the code from here.
          </p>
        )}
        {state === "waiting" && (
          <p>
            Nothing happens there? Scan the code once more. If that doesn’t help, that tab was
            closed or is in another browser: <a href={import.meta.env.BASE_URL}>start again here</a>
            .
          </p>
        )}
      </div>
    </Splash>
  );
}

/** Another site could lay its own things over this page, and so get a tap on Accept. */
export const InsideAnotherSite = () => (
  <main class="splash">
    <img src={`${import.meta.env.BASE_URL}icon.svg`} alt="" />
    <div class="splash-text pass-on">
      <p>bumblebee doesn’t work inside another page.</p>
      <a class="button primary" href={import.meta.env.BASE_URL} target="_blank" rel="noopener">
        Open bumblebee
      </a>
    </div>
  </main>
);

const Splash = ({ children }: { children?: ComponentChildren }) => (
  <main class="splash">
    <img src={`${import.meta.env.BASE_URL}icon.svg`} alt="bumblebee" />
    {children}
  </main>
);
