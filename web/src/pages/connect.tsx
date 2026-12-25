import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { renderSVG } from "uqr";
import { isHandheld } from "../device-name";
import { WHY_CAMERA } from "../direct/own-address";
import { Dialog, errorText, FieldForm } from "../ui";
import type { Opened } from "./app";
import { awaitHandedOver, codeIn, codeLink } from "./code-link";
import { CodeError, readCode } from "./codes";
import type { HandIntroducer } from "./hand-introducer";
import { HandLink } from "./hand-link";
import { Scanner } from "./scanner";

type Step =
  /** Opened with the code of a device that began. Nothing is contacted before the person agrees. */
  | { at: "asking"; received: string }
  /** `why`: what the browser asks for just now. */
  | { at: "preparing"; why?: string }
  /** This device began, and the other one has to read its code. */
  | { at: "first"; code: string }
  /** This device began, and has to read the code of the other one. */
  | { at: "scan"; code: string }
  /** The other device began, and has to read the code of this one. */
  /** `late`: what to do when this takes long. */
  | { at: "second"; code: string; late?: string }
  | { at: "connecting" }
  | { at: "connected"; id: string; name: string }
  | { at: "failed"; message: string };

/** Most people have scanned the second code by then. */
const LATE_AFTER = 45_000;
const NEXT = "Next: scan its code";

/** Two devices connect with two codes: the second device reads the first one, and answers. */
export function Connect(props: {
  introducer: HandIntroducer;
  /** The code of the device that began, when this page was opened with it. */
  received: Opened | null;
  /** A transfer lost its connection, or waits for one. */
  hasTransfer: boolean;
  /** Something came that the person has to answer. */
  isAsked: boolean;
  /** Opens the browser's own window, so it has to be called while a tap is handled. */
  onSend: (peerId: string) => void;
  onClose: () => void;
}) {
  const { introducer } = props;
  const [step, setStep] = useState<Step>(
    props.received ? { at: "asking", received: props.received.code } : { at: "preparing" },
  );
  const [problem, setProblem] = useState<string | null>(null);
  const link = useRef<HandLink | null>(null);
  /** Counts what the person began here. What an earlier try still finds out is of no use. */
  const tries = useRef(0);

  /** Ends what was going on. Returns whether nothing newer has begun. */
  const startOver = (next: Step) => {
    const number = ++tries.current;
    link.current?.close();
    link.current = null;
    setProblem(null);
    setStep(next);
    return () => tries.current === number;
  };
  const failIf = (isCurrent: () => boolean) => (error: unknown) => {
    if (isCurrent()) setStep({ at: "failed", message: errorText(error) });
  };
  const explainIf = (isCurrent: () => boolean) => () => {
    if (isCurrent()) setStep({ at: "preparing", why: WHY_CAMERA });
  };
  const isConnected = async (made: HandLink, isCurrent: () => boolean) => {
    const { id, name } = await introducer.add(made);
    if (!isCurrent()) return;
    link.current = null; // from now on the introducer has it
    setStep({ at: "connected", id, name });
  };

  const begin = () => {
    const isCurrent = startOver({ at: "preparing" });
    HandLink.offer(explainIf(isCurrent))
      .then(({ link: made, code }) => {
        if (!isCurrent()) return made.close();
        link.current = made;
        setStep({ at: "first", code });
      })
      .catch(failIf(isCurrent));
  };
  const answer = (received: string) => {
    const isCurrent = startOver({ at: "preparing" });
    HandLink.answer(received, explainIf(isCurrent))
      .then(async ({ link: made, code }) => {
        if (!isCurrent()) return made.close();
        link.current = made;
        setStep({ at: "second", code });
        // This side can't notice that the other one read the code and failed.
        const late = setTimeout(() => {
          if (isCurrent()) setStep({ at: "second", code, late: made.whyUnreachable });
        }, LATE_AFTER);
        await made.opened.finally(() => clearTimeout(late));
        await isConnected(made, isCurrent);
      })
      .catch(failIf(isCurrent));
  };
  const finish = async (code: string) => {
    const made = link.current;
    if (!made) return;
    const number = tries.current;
    const isCurrent = () => tries.current === number;
    setProblem(null);
    // After a wrong code the right one may follow, so then nothing changes on the screen.
    if (made.expects(code)) setStep({ at: "connecting" });
    try {
      await made.finish(code);
      await isConnected(made, isCurrent);
    } catch (error) {
      if (error instanceof CodeError) throw error;
      failIf(isCurrent)(error);
    }
  };
  /** Both people may have begun. Then the one that scans goes on as the second device. */
  const take = async (text: string) => {
    const code = codeIn(text);
    const isOther = "code" in step && step.code !== code;
    if (readCode(code).kind === "offer" && isOther) answer(code);
    else await finish(code);
  };

  const { received } = props;
  // In the same window, because one that closes goes back in the history, and would close the next.
  useEffect(() => {
    if (received) startOver({ at: "asking", received: received.code });
    else begin();
  }, [received]);
  useEffect(
    () => () => {
      tries.current++;
      link.current?.close();
    },
    [],
  );
  const isInTheWay = step.at === "connected" && props.isAsked;
  useEffect(() => {
    if (isInTheWay) props.onClose();
  }, [isInTheWay]);
  const isWaiting = step.at === "first" || step.at === "scan";
  useEffect(() => {
    if (!isWaiting) return;
    return awaitHandedOver(
      (code) => link.current?.expects(code) ?? false,
      (code) => void finish(code).catch((error) => setProblem(errorText(error))),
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
        {step.at === "preparing" && <p role="status">{step.why ?? "Making a code…"}</p>}
        {step.at === "first" && (
          <>
            <StepTitle step={1} text="The other device scans this" />
            <p>
              Use its camera. The code opens this page there. Tap Connect there, and it shows a code
              too. Both need to be on the same Wi-Fi, or one on the hotspot of the other.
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
              hint="On the other device, tap “The other device can’t scan it?” and send yourself the link."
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
            <p role="status">
              {step.late
                ? "Not connected yet. If the other device has not scanned this code, take your time: it still works."
                : "Waiting for the other device…"}
            </p>
            {step.late && (
              <p class="error" role="alert">
                If it has: {step.late} Then start again there with a new code.
              </p>
            )}
            <OtherWay
              title="The other device can’t scan it?"
              text="Send yourself this link, for example by email. Open it on the device where you began, in the same browser."
              code={step.code}
            />
          </>
        )}
        {step.at === "connecting" && <p role="status">Connecting…</p>}
        {step.at === "connected" && (
          <>
            <p class="untrusted" role="status">
              Connected to <strong>{step.name}</strong>.{" "}
              {!props.hasTransfer && "Now either device can send. "}Keep this page open on both.
            </p>
            {props.hasTransfer ? (
              <button type="button" class="button primary" onClick={props.onClose}>
                Show the transfer
              </button>
            ) : (
              <button
                type="button"
                class="button primary"
                onClick={() => {
                  props.onSend(step.id);
                  props.onClose();
                }}
              >
                Choose files to send
              </button>
            )}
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
