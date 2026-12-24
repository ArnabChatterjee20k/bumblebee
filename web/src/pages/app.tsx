import { useEffect, useState } from "preact/hooks";
import { loadName, saveName } from "../device-name";
import { createDirect } from "../direct";
import { Home } from "../home";
import { useChanges } from "../observable";
import { forgetOldCode, handOver, isAnswer, leave, takeCode } from "./code-link";
import { Connect } from "./connect";
import { HandIntroducer } from "./hand-introducer";

const RELEASES = "https://github.com/ArnabChatterjee20k/bumblebee/releases";

/** The page without a server: people connect two devices with two codes. */
export function App() {
  const [opened, setOpened] = useState(takeCode);
  useEffect(() => {
    forgetOldCode();
    // Also when a code is opened in a tab that has the page already.
    const check = () => {
      const code = takeCode();
      if (code && isAnswer(code)) leave(code);
      else if (code) setOpened(code);
    };
    addEventListener("hashchange", check);
    return () => removeEventListener("hashchange", check);
  }, []);
  const [isPassingOn] = useState(() => opened !== null && isAnswer(opened));
  if (isPassingOn && opened) return <PassOn code={opened} />;
  return <Main received={opened} onTaken={() => setOpened(null)} />;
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

function Main({ received, onTaken }: { received: string | null; onTaken: () => void }) {
  const [name, setName] = useState(loadName);
  const [{ direct, introducer }] = useState(() => start(name));
  const [isConnecting, setConnecting] = useState(false);
  useChanges(direct);
  useEffect(() => {
    direct.start();
    return () => direct.stop();
  }, []);
  const { lost } = introducer;
  return (
    <>
      {lost.length > 0 && (
        <p class="banner" role="alert">
          The connection to <span class="untrusted">{lost.join(", ")}</span> ended. What has arrived
          is kept. To go on, connect the devices again.
          <button type="button" class="button" onClick={() => setConnecting(true)}>
            Connect again
          </button>
        </p>
      )}
      <Home
        session={null}
        direct={direct}
        name={name}
        onRename={async (changed) => {
          saveName(changed);
          direct.setName(changed);
          setName(changed);
        }}
        onConnect={() => setConnecting(true)}
      />
      <About />
      {(isConnecting || received) && (
        <Connect
          key={received}
          introducer={introducer}
          received={received}
          onClose={() => {
            setConnecting(false);
            onTaken();
          }}
        />
      )}
    </>
  );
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
        Both devices have to be on the same Wi-Fi, with this page open on both until everything has
        arrived.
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
    <main class="splash">
      <img src={`${import.meta.env.BASE_URL}icon.svg`} alt="bumblebee" />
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
    </main>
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
