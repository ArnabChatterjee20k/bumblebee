import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { renderSVG } from "uqr";
import { isHandheld } from "../device-name";
import { Dialog, errorText, FieldForm } from "../ui";
import { awaitHandedOver, codeIn, codeLink } from "./code-link";
import { CodeError, readCode } from "./codes";
import type { HandIntroducer } from "./hand-introducer";
import { HandLink } from "./hand-link";
import { Scanner } from "./scanner";

type Step =
  /** Opened with the code of a device that began. Nothing is contacted before the person agrees. */
  | { at: "asking"; received: string }
  | { at: "preparing" }
  /** This device began, and the other one has to read its code. */
  | { at: "first"; code: string }
  /** This device began, and has to read the code of the other one. */
  | { at: "scan"; code: string }
  /** The other device began, and has to read the code of this one. */
  | { at: "second"; code: string }
  | { at: "connecting" }
  | { at: "connected"; name: string }
  | { at: "failed"; message: string };

const NEXT = "Next: scan its code";

/** Two devices connect with two codes: the second device reads the first one, and answers. */
export function Connect(props: {
  introducer: HandIntroducer;
  /** The code of the device that began, when this page was opened with it. */
  received: string | null;
  onClose: () => void;
}) {
  const { introducer } = props;
  const [step, setStep] = useState<Step>(
    props.received ? { at: "asking", received: props.received } : { at: "preparing" },
  );
  const [problem, setProblem] = useState<string | null>(null);
  const link = useRef<HandLink | null>(null);
  const isClosed = useRef(false);

  const fail = (error: unknown) => {
    if (!isClosed.current) setStep({ at: "failed", message: errorText(error) });
  };
  /** Keeps the newest link only, and none when the window was closed meanwhile. */
  const keep = (made: HandLink) => {
    if (isClosed.current) made.close();
    else link.current = made;
    return !isClosed.current;
  };
  const drop = () => {
    link.current?.close();
    link.current = null;
  };
  const isConnected = async (made: HandLink) => {
    const name = await introducer.add(made);
    link.current = null; // from now on the introducer has it
    if (!isClosed.current) setStep({ at: "connected", name });
  };

  const begin = () => {
    drop();
    setProblem(null);
    setStep({ at: "preparing" });
    HandLink.offer()
      .then(({ link: made, code }) => {
        if (keep(made)) setStep({ at: "first", code });
      })
      .catch(fail);
  };
  const answer = (received: string) => {
    drop();
    setProblem(null);
    setStep({ at: "preparing" });
    HandLink.answer(received)
      .then(async ({ link: made, code }) => {
        if (!keep(made)) return;
        setStep({ at: "second", code });
        await made.opened;
        await isConnected(made);
      })
      .catch(fail);
  };
  const finish = async (code: string) => {
    const made = link.current;
    if (!made) return;
    setProblem(null);
    // After a wrong code the right one may follow, so then nothing changes on the screen.
    if (made.expects(code)) setStep({ at: "connecting" });
    try {
      await made.finish(code);
      await isConnected(made);
    } catch (error) {
      if (error instanceof CodeError) throw error;
      fail(error);
    }
  };
  /** Both people may have begun. Then the one that scans goes on as the second device. */
  const take = async (text: string) => {
    const code = codeIn(text);
    const isOther = "code" in step && step.code !== code;
    if (readCode(code).kind === "offer" && isOther) answer(code);
    else await finish(code);
  };

  useEffect(() => {
    if (!props.received) begin();
    return () => {
      isClosed.current = true;
      drop();
    };
  }, [props.received]);
  const isWaiting = step.at === "first" || step.at === "scan";
  useEffect(() => {
    if (!isWaiting) return;
    return awaitHandedOver(
      (code) => link.current?.expects(code) ?? false,
      (code) => void finish(code).catch(fail),
    );
  }, [isWaiting]);

  return (
    <Dialog title="Connect a device" onClose={props.onClose}>
      <div class="invite">
        {step.at === "asking" && (
          <>
            <h3 class="step">Connect to the other device?</h3>
            <p>
              You opened the code of another device. Connect if you just scanned it yourself, or
              know who sent it. Then this page shows a code too.
            </p>
            <div class="actions">
              <button type="button" class="button primary" onClick={() => answer(step.received)}>
                Connect
              </button>
              <button type="button" class="button" onClick={props.onClose}>
                Not now
              </button>
            </div>
          </>
        )}
        {step.at === "preparing" && <p role="status">Making a code…</p>}
        {step.at === "first" && (
          <>
            <StepTitle step={1} text="The other device scans this" />
            <p>
              Use its camera. The code opens this page there. Tap Connect there, and it shows a code
              too. Both need to be on the same Wi-Fi.
            </p>
            <CodeImage code={step.code} />
            <button
              type="button"
              class="button primary"
              onClick={() => setStep({ at: "scan", code: step.code })}
            >
              {NEXT}
            </button>
            <OtherWay
              title="The other device has no camera?"
              text="Open this link in its browser and tap Connect. You can send it to yourself, for example by email."
              code={step.code}
            />
          </>
        )}
        {step.at === "scan" && (
          <>
            <StepTitle step={2} text="Scan the code on the other device" />
            <p>It shows one after it has scanned yours. Hold it in front of this camera.</p>
            <Scanner
              onText={(text) => {
                take(text).catch((error) => setProblem(errorText(error)));
              }}
            />
            <p class="error" role="alert">
              {problem}
            </p>
            <button
              type="button"
              class="button"
              onClick={() => {
                setProblem(null);
                setStep({ at: "first", code: step.code });
              }}
            >
              Back to my code
            </button>
            <hr />
            {isHandheld() && (
              <p>
                Or scan it with this device’s camera app. That opens another tab, which passes the
                code on to this one. Then come back here, and leave that tab open.
              </p>
            )}
            <FieldForm
              label="Or paste its link"
              hint="On the other device, tap “This camera can’t scan it?” and send yourself the link."
              action="Connect"
              maxLength={2000}
              exact
              onSubmit={take}
            />
          </>
        )}
        {step.at === "second" && (
          <>
            <StepTitle step={2} text="The other device scans this" />
            <p>
              Go back to the device where you began. Tap “{NEXT}” there and hold its camera in front
              of this code. Keep this page open.
            </p>
            <CodeImage code={step.code} />
            <p role="status">Waiting for the other device…</p>
            <OtherWay
              title="This camera can’t scan it?"
              text="Send yourself this link, for example by email. Open it on the device where you began, in the same browser."
              code={step.code}
            />
          </>
        )}
        {step.at === "connecting" && <p role="status">Connecting…</p>}
        {step.at === "connected" && (
          <>
            <p class="untrusted" role="status">
              Connected to <strong>{step.name}</strong>. Now either device can send. Keep this page
              open on both.
            </p>
            <button type="button" class="button primary" onClick={props.onClose}>
              Choose files to send
            </button>
          </>
        )}
        {step.at === "failed" && (
          <>
            <p class="error" role="alert">
              {step.message}
            </p>
            <button type="button" class="button primary" onClick={begin}>
              Start again with a new code
            </button>
          </>
        )}
        {(step.at === "first" || step.at === "second" || step.at === "connecting") && (
          <p class="hint">
            If the browser asks whether this page may reach devices on your network, allow it.
          </p>
        )}
      </div>
    </Dialog>
  );
}

const StepTitle = ({ step, text }: { step: 1 | 2; text: string }) => (
  <h3 class="step">
    <span>Step {step} of 2</span> {text}
  </h3>
);

function CodeImage({ code }: { code: string }) {
  const svg = useMemo(() => renderSVG(codeLink(code), { border: 2 }), [code]);
  return (
    <img
      class="qr by-hand"
      alt="QR code for the other device"
      src={`data:image/svg+xml,${encodeURIComponent(svg)}`}
    />
  );
}

/** For devices without a camera. */
function OtherWay({ title, text, code }: { title: string; text: string; code: string }) {
  const url = codeLink(code);
  const [copied, setCopied] = useState<string | null>(null);
  const copy = () =>
    navigator.clipboard.writeText(url).then(
      () => setCopied("Copied."),
      () => setCopied("This browser didn’t copy it. Select the link and copy it yourself."),
    );
  return (
    <details>
      <summary>{title}</summary>
      <p>{text}</p>
      <p class="code-link">{url}</p>
      <div class="actions">
        <button type="button" class="button" onClick={copy}>
          Copy the link
        </button>
        {"share" in navigator && (
          <button
            type="button"
            class="button"
            onClick={() => void navigator.share({ url }).catch(() => {})}
          >
            Share it
          </button>
        )}
      </div>
      <p class="hint" role="status">
        {copied}
      </p>
    </details>
  );
}
