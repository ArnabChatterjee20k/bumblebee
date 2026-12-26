import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { renderSVG } from "uqr";
import { ConnectionDetails } from "../connection-details";
import { ConnectionHints } from "../connection-hints";
import { isHandheld } from "../device-name";
import { WHY_CAMERA } from "../direct/own-address";
import type { Connecting, Purpose } from "../home";
import { errorText, FieldForm, StepTitle, useCopy } from "../ui";
import type { Opened } from "./app";
import { awaitFirstCodeUsed, awaitHandedOver, claimFirstCode, codeIn, codeLink } from "./code-link";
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
  /** The camera is on. With a code this device began, and now has to read the one of the other. */
  | { at: "scan"; code: string | null }
  /** The other device began, and has to read the code of this one. */
  /** `late`: what to do when this takes long. */
  | { at: "second"; code: string; late?: string }
  | { at: "connecting" }
  /** `isLate`: the files should have been here by now. */
  | { at: "connected"; name: string; isLate?: boolean }
  | { at: "failed"; message: string };

/** Most people have scanned the second code by then. */
const LATE_AFTER = 45_000;
/** The other device offers its files by itself. */
const FILES_LATE_AFTER = 12_000;
const NEXT = "The other device shows a code";

/**
 * Two devices connect with two codes: the second device reads the first one, and answers. Whoever
 * sends begins, because the one that receives has nothing else to do than to hold up its camera.
 */
export function Connect(props: {
  introducer: HandIntroducer;
  purpose: Purpose;
  /** This device shows the first code. */
  begins: boolean;
  /** The code of the device that began, when this page was opened with it. */
  received: Opened | null;
  /** The transfer of this tab that lost its connection, or waits for one. */
  unfinished: string | null;
  /** The other device may have nothing left to send for it. */
  isMaybeUnneeded: boolean;
  onConnected: (peerId: string) => void;
  onConnecting: (connecting: Connecting) => void;
  onClose: () => void;
}) {
  const { introducer, purpose } = props;
  // Connecting takes a while, and other files may have been chosen since it began.
  const latest = useRef(props);
  latest.current = props;
  const first = (): Step => {
    if (props.received) return { at: "asking", received: props.received.code };
    return props.begins ? { at: "preparing" } : { at: "scan", code: null };
  };
  const [step, setStep] = useState<Step>(first);
  const [problem, setProblem] = useState<string | null>(null);
  /** The camera reads nothing. */
  const [isSlow, setSlow] = useState(false);
  const link = useRef<HandLink | null>(null);
  /** This device showed a first code, and then read the one of the other. Theirs may have too. */
  const own = useRef<{ link: HandLink; code: string } | null>(null);
  /** Counts what the person began here. What an earlier try still finds out is of no use. */
  const tries = useRef(0);

  const closeAll = () => {
    link.current?.close();
    own.current?.link.close();
    link.current = own.current = null;
  };
  /** Ends what was going on. Returns whether nothing newer has begun. */
  const startOver = (next: Step) => {
    const number = ++tries.current;
    closeAll();
    setProblem(null);
    setSlow(false);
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
    closeAll();
    setStep({ at: "connected", name });
    latest.current.onConnected(id);
  };

  const begin = () => {
    const isCurrent = startOver({ at: "preparing" });
    HandLink.offer(explainIf(isCurrent))
      .then(({ link: made, code }) => {
        if (!isCurrent()) return made.close();
        link.current = made;
        // Its person looks at a new code now, and this one is of no more use.
        made.onReached = () => {
          made.onReached = () => {};
          setStep((now) => (now.at === "first" ? { at: "scan", code } : now));
        };
        setStep({ at: "first", code });
      })
      .catch(failIf(isCurrent));
  };
  const answer = (received: string) => {
    const mine = "code" in step && step.code !== null && link.current;
    const kept = mine ? { link: mine, code: step.code as string } : null;
    if (kept) link.current = null;
    const isCurrent = startOver({ at: "preparing" });
    own.current = kept;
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
  const left = step.at === "asking" ? props.received?.left : undefined;
  const agree = () => {
    if (step.at !== "asking") return;
    if (left) claimFirstCode(left);
    answer(step.received);
  };
  /** Both read the first code of the other, so now nobody scans. This one goes on as the first. */
  const goBackToOwn = () => {
    const kept = own.current;
    if (!kept) return;
    own.current = null;
    startOver({ at: "scan", code: kept.code });
    link.current = kept.link;
  };
  const finish = async (code: string) => {
    const made = link.current;
    if (!made) throw new CodeError(NOT_FIRST);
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
    const step = first();
    if (step.at === "preparing") begin();
    else startOver(step);
  }, [received]);
  useEffect(
    () => () => {
      tries.current++;
      closeAll();
      latest.current.onConnecting("no");
    },
    [],
  );
  useEffect(() => {
    if (step.at !== "connected") return;
    const timer = setTimeout(() => setStep({ ...step, isLate: true }), FILES_LATE_AFTER);
    return () => clearTimeout(timer);
  }, [step.at]);
  const isIdle = step.at === "scan" && step.code === null;
  const connecting = step.at === "connected" ? "done" : isIdle ? "no" : "yes";
  // Before anything that comes from the new connection.
  useLayoutEffect(() => latest.current.onConnecting(connecting), [connecting]);
  const isWaiting = step.at === "first" || (step.at === "scan" && step.code !== null);
  useEffect(() => {
    if (!isWaiting) return;
    return awaitHandedOver(
      (code) => link.current?.expects(code) ?? false,
      (code) => void finish(code).catch((error) => setProblem(errorText(error))),
    );
  }, [isWaiting]);

  useEffect(() => {
    if (left) return awaitFirstCodeUsed(left, () => latest.current.onClose());
  }, [left]);

  const [hasNoCamera, setHasNoCamera] = useState(false);
  const showScanner = (code: string | null) => setStep({ at: "scan", code });
  return (
    // With a key, so that a step begins with its title, also for the keyboard and screen readers.
    <div class="invite" key={step.at}>
      {step.at === "asking" && (
        <>
          <StepTitle>
            {props.unfinished ? "Connect again?" : "Get files from the other device?"}
          </StepTitle>
          {props.unfinished && <p class="untrusted">Not finished here: {props.unfinished}</p>}
          <p>
            You opened the code of another device. Go on if you just scanned it yourself, or know
            who sent it.
          </p>
          <div class="actions">
            <button type="button" class="button primary" onClick={agree}>
              {props.unfinished ? "Connect" : "Receive"}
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
          <StepTitle>Scan this with the other device</StepTitle>
          {purpose.is === "send" && purpose.why && <p class="untrusted notice">{purpose.why}</p>}
          <p>
            {purpose.is === "send" ? "Tap “Receive” there" : "Tap “Connect again” there"}, or use
            its camera app.
          </p>
          <CodeImage code={step.code} />
          {purpose.is === "send" && <p class="untrusted what">Sends {purpose.what}</p>}
          <button type="button" class="button primary" onClick={() => showScanner(step.code)}>
            {NEXT}
          </button>
          <OtherWay
            title="The other device has no camera?"
            text="Open this link in its browser and tap Receive. You can send it to yourself, for example by email."
            code={step.code}
          />
          {/* Back from the camera, which read nothing. */}
          {isSlow && <ConnectionDetails />}
        </>
      )}
      {step.at === "scan" && (
        <>
          <StepTitle>
            {step.code === null
              ? "Scan the code on the other device"
              : "Now scan the code on the other device"}
          </StepTitle>
          {step.code === null && (
            <p>
              {purpose.is === "receive"
                ? "Tap “Send” there and choose the files. Then it shows a code."
                : "Tap “Connect again” there. Then it shows a code."}
              {purpose.is === "again" &&
                props.isMaybeUnneeded &&
                " No such button there? Then it may need nothing more. Close this and tap Cancel."}
            </p>
          )}
          <div class="viewfinder">
            <Scanner
              onText={(text) => {
                setSlow(false);
                take(text).catch((error) => setProblem(errorText(error)));
              }}
              onProblem={() => setHasNoCamera(true)}
              onSlow={() => setSlow(true)}
            />
            {/* Always there, because screen readers only tell what changes in it. The page doesn't
                know whether the code is too far away or too near. */}
            <p role="status">
              {isSlow && !hasNoCamera && !problem
                ? "No code read yet. Move closer or back, or wipe the lens."
                : null}
            </p>
          </div>
          <p class="error" role="alert">
            {problem}
          </p>
          {step.code !== null && (
            <button
              type="button"
              class="button"
              onClick={() => {
                setProblem(null);
                setStep({ at: "first", code: step.code as string });
              }}
            >
              Back to my code
            </button>
          )}
          <details open={hasNoCamera}>
            <summary>Without this camera</summary>
            {isHandheld() && (
              <p>
                Scan it with this device’s camera app.{" "}
                {step.code === null
                  ? "That opens this page in another tab. Go on there."
                  : "That opens another tab, which passes the code on to this one. Then come back here, and leave that tab open."}
              </p>
            )}
            <FieldForm
              label="Paste its link"
              hint={
                step.code === null
                  ? "On the other device, tap “The other device has no camera?” and send yourself the link."
                  : "On the other device, tap “The other device can’t scan it?” and send yourself the link."
              }
              action="Connect"
              maxLength={2000}
              exact
              onSubmit={take}
            />
          </details>
          {isSlow && <ConnectionDetails />}
        </>
      )}
      {step.at === "second" && (
        <>
          <StepTitle>Now show this to the other device</StepTitle>
          <p role="status">
            {step.late
              ? "Not connected yet. Take your time: this code still works."
              : `Hold it in front of its camera. If that is not on, tap “${NEXT}” there.`}
          </p>
          {/* Above the code, because on a small phone nothing below it is seen. */}
          {step.late && (
            <details class="not-yet">
              <summary>Scanned, but nothing happens?</summary>
              <p>{step.late} Then start again there with a new code.</p>
              <ConnectionHints problem={step.late} />
            </details>
          )}
          <CodeImage code={step.code} />
          <p>Waiting for the other device…</p>
          {own.current && (
            <>
              <p>Do both show “Now show this to the other device”? Then tap here on one of them:</p>
              <button type="button" class="button" onClick={goBackToOwn}>
                {NEXT}
              </button>
            </>
          )}
          <OtherWay
            title="The other device can’t scan it?"
            text="Send yourself this link, for example by email. Open it on the device where you began, in the same browser."
            code={step.code}
          />
          {/* Only the other device notices when it fails. */}
          <ConnectionDetails />
        </>
      )}
      {step.at === "connecting" && <p role="status">Connecting…</p>}
      {step.at === "connected" && (
        <>
          <p class="untrusted" role="status">
            Connected to <strong>{step.name}</strong>.{" "}
            {step.isLate
              ? "But no files have come yet. Choose them again there, or start again on both with a new code."
              : "Its files show up here in a moment. Keep this page open on both."}
          </p>
          <div class="actions">
            <button type="button" class="button primary" onClick={props.onClose}>
              OK
            </button>
            {step.isLate && (
              <button
                type="button"
                class="button"
                onClick={() => startOver({ at: "scan", code: null })}
              >
                Scan a new code
              </button>
            )}
          </div>
        </>
      )}
      {step.at === "failed" && (
        <>
          <p class="error" role="alert">
            {step.message}
          </p>
          <button
            type="button"
            class="button primary"
            onClick={() => (props.begins ? begin() : startOver({ at: "scan", code: null }))}
          >
            {props.begins ? "Start again with a new code" : "Scan again"}
          </button>
          <ConnectionHints problem={step.message} />
          <ConnectionDetails />
        </>
      )}
      {(step.at === "first" || step.at === "second" || step.at === "connecting") && (
        <p class="hint">
          Both need to be on the same Wi-Fi, or one on the hotspot of the other. If the browser asks
          whether this page may reach devices on your network, allow it.
        </p>
      )}
    </div>
  );
}

const NOT_FIRST =
  "This is a second code. Scan the one that the other device shows after you chose the files there.";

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
  const { copy, copied } = useCopy(url);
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
