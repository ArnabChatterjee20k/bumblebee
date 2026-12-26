import type { ComponentChildren, Ref } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { getSettings, type Recipient, type ServerState, type Settings, type Transfer } from "./api";
import { ChooseComputer } from "./choose-computer";
import { ChooseRecipient, describeFiles } from "./choose-recipient";
import { ClosedWhileChoosing } from "./closed-while-choosing";
import { onComputer } from "./device-name";
import type { Direct, DirectTransfer, OutgoingFile } from "./direct";
import {
  DirectCard,
  directActive,
  directStatus,
  isMaybeUnneeded,
  StoredCard,
  UnfinishedSendCard,
} from "./direct-transfers";
import { goneText } from "./gone";
import { type Handled, useHandled } from "./handled";
import { Icon } from "./icons";
import { sentYou, useIncoming, type Waiting, waitingFiles } from "./incoming";
import { forgetInterruptedChoice, interruptedChoice, noteConnected } from "./interrupted-choice";
import { useKnownDevices } from "./known-devices";
import { newestFirst } from "./newest-first";
import { useChanges } from "./observable";
import { CodeForOther, Receive, useNewcomer } from "./other-device";
import { useScreenOn } from "./screen-on";
import { SendPanel } from "./send-panel";
import {
  arrivingStatus,
  GoneCard,
  ReadyCard,
  ServerTransferCard,
  UploadCard,
  uploadStatus,
} from "./server-transfers";
import type { Session } from "./session";
import { SettingsDialog } from "./settings-dialog";
import { useSettledPeers } from "./settled-peers";
import { useStandstill } from "./standstill";
import { COMPUTER, listTargets, namedTarget, ownName, type Target, wayBefore } from "./targets";
import { Dialog, errorText, StepTitle } from "./ui";
import { useDirectSends } from "./unfinished-sends";

/** Why two devices get connected: to send these files, to get some, or to go on with a transfer. */
export type Purpose =
  { is: "send"; what: string; why: string | null } | { is: "receive" } | { is: "again" };

/** Whether closing the window would end something. */
export type Connecting = "no" | "yes" | "done";

export interface ByHand {
  codes: (props: {
    purpose: Purpose;
    onConnected: (peerId: string) => void;
    onConnecting: (connecting: Connecting) => void;
    onClose: () => void;
  }) => ComponentChildren;
  /** Where another device has the name of this one, and what tells this one apart there. */
  ownMarks: { at: string; mark: string }[];
  /** What the page around this one wants to be opened. */
  wanted: "receive" | "again" | null;
  onClose: () => void;
}

type Open =
  | {
      is: "recipient" | "code";
      files: OutgoingFile[];
      /** Why the devices have to be connected again. */
      why?: string;
      /** The send of these files that failed for that. */
      insteadOf?: string;
      /** Who has just connected, after the code was shown. */
      newcomer?: string;
    }
  | { is: "receive" | "again" | "settings" };

const ANSWER_AT_MOST = 1500;

const HAS_LEFT =
  "The other device is not connected any more. Connect it again, and it gets these files.";

/** On the computer itself its files are already there. */
const recipientsOf = (targets: Target[]) =>
  targets.filter(({ key }) => !(onComputer() && key === COMPUTER));

const TITLES = { recipient: "Send", code: "Send", receive: "Receive", again: "Connect again" };

export function Home(props: {
  /** null when the server only introduces devices to each other. */
  session: Session | null;
  direct: Direct;
  name: string;
  version: string | null;
  onRename: (name: string) => Promise<void>;
  /** Something to say about the name of this device. */
  nameNote?: ComponentChildren;
  /** On the page without a server, where people connect devices by hand and none are remembered. */
  byHand?: ByHand;
}) {
  const { session, direct, name, byHand } = props;
  useChanges(session);
  useChanges(direct);
  useKnownDevices(direct.state.peers);
  const [open, setOpen] = useState<Open | null>(null);
  const [choosingComputer, setChoosingComputer] = useState(false);
  /** The one device that is connected is not the one that gets the files. */
  const [wantsOther, setWantsOther] = useState(false);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [settingsProblem, setSettingsProblem] = useState<string | null>(null);
  const isOwner = session?.state?.me.owner ?? false;
  useEffect(() => {
    if (!isOwner) return;
    setSettingsProblem(null);
    getSettings().then(setSettings, (error) => setSettingsProblem(errorText(error)));
  }, [isOwner, open?.is]);

  const isSending =
    session?.uploads.some((upload) => upload.active || upload.status === "paused") ||
    direct.state.transfers.some(
      (transfer) =>
        directActive(transfer) && transfer.status !== "waiting" && !isMaybeUnneeded(transfer),
    );
  useEffect(() => {
    if (!isSending) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [isSending]);

  const isRunning =
    session?.uploads.some((upload) => upload.active) ||
    direct.state.transfers.some(
      (transfer) =>
        directActive(transfer) &&
        !["waiting", "pinNeeded", "paused"].includes(transfer.status) &&
        !isMaybeUnneeded(transfer),
    );
  const transferred = () =>
    sum(session?.uploads.map((upload) => upload.transferred) ?? []) +
    sum(direct.state.transfers.map((transfer) => transfer.transferred));
  useScreenOn(isRunning ?? false, transferred);
  useStandstill(isRunning ?? false, transferred);

  const { handled, handle } = useHandled(session?.state?.transfers ?? []);
  const waiting = waitingFiles(direct.state.transfers, session?.state ?? null, handled);
  const asking = waiting.filter(({ asks }) => asks);
  const incoming = useIncoming(waiting);
  const peers = useSettledPeers(session, direct.state.peers);
  const targets = listTargets(session?.state ?? null, peers.known);
  const directSends = useDirectSends(direct, targets);
  const shownTargets = listTargets(session?.state ?? null, peers.shown);
  const recipients = recipientsOf(shownTargets);
  const only = wantsOther ? undefined : namedTarget(recipients, byHand !== undefined);

  const connectAgain = byHand && (() => setOpen({ is: "again" }));
  const wanted = byHand?.wanted ?? null;
  useEffect(() => {
    if (wanted) setOpen({ is: wanted });
  }, [wanted]);
  const close = () => {
    setOpen(null);
    setWantsOther(false);
    byHand?.onClose();
  };
  const [sendProblem, setSendProblem] = useState<string | null>(null);
  const sendDirectly = (peerId: string, files: OutgoingFile[]) => {
    setSendProblem(null);
    // It may leave between the last look at the page and the tap.
    if (byHand && !direct.state.peers.some(({ id }) => id === peerId)) {
      return setOpen({ is: "code", files, why: HAS_LEFT });
    }
    directSends.send(peerId, files).catch((error) => setSendProblem(errorText(error)));
  };
  const sendTo = ({ peerId, recipient }: Target, isDirect: boolean, files: OutgoingFile[]) => {
    if (!isDirect && recipient) session?.send(recipient, files);
    else if (isDirect && peerId) sendDirectly(peerId, files);
  };
  const askAgain = (is: "recipient" | "code", { id, message }: DirectTransfer) =>
    setOpen({ is, files: direct.filesOf(id), why: message ?? undefined, insteadOf: id });
  const resend = (peerId: string, id: string) => {
    sendDirectly(peerId, direct.filesOf(id));
    void direct.dismiss(id);
  };
  const isDeserted = byHand && open?.is === "recipient" && recipients.length === 0;
  useEffect(() => {
    if (isDeserted)
      setOpen((now) => (now && "files" in now ? { ...now, is: "code", why: HAS_LEFT } : now));
  }, [isDeserted]);
  const sendAgain = (transfer: DirectTransfer, to?: string) => {
    if (to) return resend(to, transfer.id);
    // One that waits for an answer is connected, and that didn't help.
    if (!transfer.unsent || recipients.length === 0) return askAgain("code", transfer);
    const { id } = transfer.peer;
    if (recipients.some(({ peerId }) => peerId === id)) resend(id, transfer.id);
    else askAgain("recipient", transfer);
  };
  const silent = direct.state.transfers.filter(({ unsent }) => unsent === "silent");
  const saidBefore = useRef<string[]>([]);
  useEffect(() => {
    const news = silent.find(({ id }) => !saidBefore.current.includes(id));
    saidBefore.current = silent.map(({ id }) => id);
    if (byHand && news && !open) askAgain("code", news);
  }, [silent.map(({ id }) => id).join()]);
  const replaced =
    open && "insteadOf" in open
      ? direct.state.transfers.find(({ id }) => id === open.insteadOf)
      : undefined;
  const hasBegun = replaced !== undefined && !replaced.unsent && replaced.status !== "waiting";
  useEffect(() => {
    if (hasBegun) close(); // the other device answered after all
  }, [hasBegun]);
  /** Only to the device that the files were for. It has proven that, which a name doesn't. */
  const sendUnsent = (peerId: string) => {
    for (const { id, unsent, peer } of direct.state.transfers) {
      if (unsent && peer.id === peerId) resend(peerId, id);
    }
  };
  const [interrupted, setInterrupted] = useState(interruptedChoice);
  const byHandNames = byHand ? direct.state.peers.map((peer) => peer.name) : [];
  useEffect(() => noteConnected(byHandNames), [byHandNames.join()]);
  const forgetInterrupted = () => {
    forgetInterruptedChoice();
    setInterrupted(null);
  };
  const newest = useRef<OutgoingFile[]>(undefined);
  /** `to`: who was named when the person began to choose. Without it, or when it left, the page asks. */
  const chosen = (files: OutgoingFile[], to?: string) => {
    setSendProblem(null);
    forgetInterrupted();
    const target = to === undefined ? undefined : recipients.find(({ key }) => key === to);
    if (target) return sendTo(target, byHand !== undefined, files);
    newest.current = files;
    const ask = (isAnyone: boolean) => {
      if (newest.current !== files) return;
      // A window that was about getting files is over, and so is its question.
      byHand?.onClose();
      // The step stays, so a code that someone is scanning is still good. These files replace no
      // earlier ones, which are sent as well.
      setOpen((now) =>
        now && "files" in now
          ? { ...now, files, insteadOf: undefined }
          : {
              is: isAnyone ? "recipient" : "code",
              files,
              why: byHand && to ? HAS_LEFT : undefined,
            },
      );
    };
    if (recipients.length > 0 || !session) return ask(recipients.length > 0);
    // Someone may have connected since the computer was asked, and must not look like a newcomer.
    const late = new Promise((resolve) => setTimeout(resolve, ANSWER_AT_MOST));
    void Promise.race([session.refresh(), late]).then(() =>
      ask(recipientsOf(listTargets(session.state, direct.state.peers)).length > 0),
    );
  };
  const newcomer = useNewcomer(session, open?.is === "code");
  useEffect(() => {
    if (!newcomer || open?.is !== "code") return;
    // Who sends directly picks that in the list.
    if (!newcomer.isInvited || wayBefore()) {
      return setOpen({ is: "recipient", files: open.files, newcomer: newcomer.name });
    }
    session?.send({ kind: "device", id: newcomer.id }, open.files);
    close();
  }, [newcomer?.id, newcomer?.isInvited]);
  const [connecting, setConnecting] = useState<Connecting>("no");
  const askedBefore = useRef(asking.map(({ key }) => key));
  const cameMeanwhile = useRef(false);
  useEffect(() => {
    const isNew = asking.some(({ key }) => !askedBefore.current.includes(key));
    askedBefore.current = asking.map(({ key }) => key);
    if (open?.is !== "receive") cameMeanwhile.current = false;
    else {
      cameMeanwhile.current ||= isNew;
      // What the window was open for has come. But closing it would end connecting to another device.
      if (connecting === "done" ? cameMeanwhile.current : isNew && connecting === "no") close();
    }
  }, [asking.map(({ key }) => key).join(), connecting]);

  const title = asking[0] ? `(${asking.length}) ${asking[0].text}` : "bumblebee";
  useEffect(() => {
    document.title = title;
    return () => {
      document.title = "bumblebee";
    };
  }, [title]);

  return (
    <>
      {incoming.bar && asking[0] && (
        <button type="button" class="waiting-bar" onClick={incoming.bar}>
          <span class="untrusted">{asking[0].text}</span>
          <strong>Show</strong>
        </button>
      )}
      <header class="top">
        <p class="brand">
          <img src={`${import.meta.env.BASE_URL}icon.svg`} alt="" />
          bumblebee
        </p>
        <div class="top-buttons">
          <button
            type="button"
            class="icon-button"
            aria-label="Settings"
            onClick={() => setOpen({ is: "settings" })}
          >
            <Icon name="settings" />
          </button>
        </div>
      </header>
      {session && !session.reachable && (
        <p class="banner" role="alert">
          Can’t reach {session.state?.computer}. Trying again…
        </p>
      )}
      {direct.state.warning && (
        <p class="banner" role="alert">
          {direct.state.warning}
        </p>
      )}
      <RefusedOffer direct={direct} class="banner" />
      {direct.state.lost && (
        <p class="banner" role="alert">
          {direct.state.lost}{" "}
          <button type="button" class="button" onClick={() => direct.confirmLost()}>
            OK
          </button>
        </p>
      )}
      {session?.reachable && session.state?.saveProblem && (
        <p class="banner" role="alert">
          {session.state.saveProblem}
        </p>
      )}
      <main class={incoming.settling ? "home settling" : "home"}>
        {incoming.shown.length > 0 && (
          <section
            ref={incoming.section}
            class={incoming.isPointedAt ? "incoming pointed-at" : "incoming"}
            aria-label="For you"
            tabIndex={-1}
          >
            <h2>For you</h2>
            <Incoming
              waiting={incoming.shown}
              direct={direct}
              byHand={byHand !== undefined}
              onConnectAgain={connectAgain}
              state={session?.state ?? null}
              onHandled={handle}
            />
          </section>
        )}
        <div class="sending">
          {interrupted && (
            <ClosedWhileChoosing
              {...interrupted}
              onChoose={chosen}
              onProblem={setSendProblem}
              onClose={forgetInterrupted}
            />
          )}
          <SendPanel
            named={only}
            onSomeoneElse={() => setWantsOther(true)}
            otherwise={
              recipients.length > 0
                ? "Then tap who gets it."
                : "Then the other device scans a code."
            }
            behind={
              !open && !choosingComputer ? "nothing" : open && "files" in open ? "files" : "other"
            }
            onChoose={chosen}
            // What waits already is what they want to receive.
            onReceive={() => (asking.length > 0 ? incoming.show() : setOpen({ is: "receive" }))}
          />
          {sendProblem && (
            <p class="error" role="alert">
              {sendProblem}
            </p>
          )}
          {session?.state && (
            <p class="relay">
              <span>
                Computer in use <strong>{session.state.computer}</strong>
              </span>
              <button
                type="button"
                class="button"
                aria-label="Change computer"
                onClick={() => setChoosingComputer(true)}
              >
                Change
              </button>
            </p>
          )}
          <p class="own-name">
            Others see this device as{" "}
            <strong>{session?.state ? ownName(session.state) : name}</strong>
          </p>
          {byHand?.ownMarks.map(({ at, mark }) => (
            <p key={`${at} ${mark}`} class="own-name">
              On <strong class="untrusted">{at}</strong>, choose{" "}
              <strong class="untrusted">
                {name} {mark}
              </strong>{" "}
              to send to this device. Another one there has or had the same name.
            </p>
          ))}
          {props.nameNote}
        </div>
        <Transfers
          session={session}
          direct={direct}
          directSends={directSends}
          targets={targets}
          shownTargets={shownTargets}
          section={incoming.below}
          saveDir={settings?.saveDir ?? null}
          connectsByHand={byHand !== undefined}
          waiting={waiting}
          handled={handled}
          onHandled={handle}
          onSendAgain={byHand && sendAgain}
          onConnectAgain={connectAgain}
        />
      </main>
      {/* One window for all steps: closing it goes back in the history, and would close the next. */}
      {open && open.is !== "settings" && (
        <Dialog title={TITLES[open.is]} isPinned onClose={close}>
          {open.is === "recipient" && (
            <ChooseRecipient
              files={open.files}
              targets={recipients}
              state={session?.state ?? null}
              newcomer={open.newcomer ?? null}
              onSend={(target, isDirect) => {
                close();
                sendTo(target, isDirect, open.files); // it may open the window again
                if (open.insteadOf) void direct.dismiss(open.insteadOf);
              }}
              onOther={() => setOpen({ ...open, is: "code" })}
            />
          )}
          {open.is === "code" && !byHand && (
            <div class="invite">
              <StepTitle>Open this page on the other device</StepTitle>
              <p class="untrusted">Then it gets {describeFiles(open.files)}.</p>
              <CodeForOther
                {...{ session, direct, settings, settingsProblem }}
                onUsed={({ id }) => {
                  sendDirectly(id, open.files);
                  close();
                }}
              />
            </div>
          )}
          {open.is === "receive" && !byHand && (
            <Receive
              {...{ session, direct, settings, settingsProblem, name }}
              othersAreHere={recipients.some(({ kind, online }) => kind === "device" && online)}
            />
          )}
          {open.is !== "recipient" &&
            byHand?.codes({
              purpose:
                open.is === "code"
                  ? {
                      is: "send",
                      what: describeFiles(open.files),
                      why: open.why ?? null,
                    }
                  : { is: open.is },
              onConnected: (id) => {
                if (open.is === "code") {
                  sendDirectly(id, open.files);
                  if (open.insteadOf) void direct.dismiss(open.insteadOf);
                }
                sendUnsent(id);
                // A transfer that goes on is what they want to see. Otherwise files are still to come.
                if (open.is !== "receive" || direct.state.transfers.some(directActive)) close();
              },
              onConnecting: setConnecting,
              onClose: close,
            })}
          {/* The banner is behind this window. */}
          {(open.is === "receive" || open.is === "again") && (
            <RefusedOffer direct={direct} class="notice" />
          )}
          {(open.is === "receive" || open.is === "again") && asking[0] && (
            <p class="untrusted also-waiting" role="status">
              {asking[0].text}. It waits until this window is closed.
            </p>
          )}
          {/* Below the code, so that it doesn't move when someone arrives. */}
          {open.is === "code" && recipients.length > 0 && (
            <button
              type="button"
              class="button to-list"
              onClick={() => setOpen({ is: "recipient", files: open.files })}
            >
              Show the devices that are here
            </button>
          )}
        </Dialog>
      )}
      {session?.state && choosingComputer && (
        <ChooseComputer
          current={session.state.computer}
          ownName={session.state.me.name}
          nearby={session.state.nearby}
          onClose={() => setChoosingComputer(false)}
        />
      )}
      {open?.is === "settings" && (
        <SettingsDialog
          {...props}
          settings={settings}
          remembers={!byHand}
          onSettings={setSettings}
          onClose={close}
        />
      )}
    </>
  );
}

function RefusedOffer({ direct, ...props }: { direct: Direct; class: string }) {
  const { refusedFrom, transfers } = direct.state;
  if (refusedFrom === null) return null;
  return (
    <p {...props} role="alert">
      <strong class="untrusted">{refusedFrom}</strong> tried to send something that this page can’t
      take. Ask for the files as a zip.
      {!transfers.some(directActive) && " If that doesn’t help, reload the page on both devices."}{" "}
      <button type="button" class="button" onClick={() => direct.confirmRefused()}>
        Got it
      </button>
    </p>
  );
}

const sum = (numbers: number[]) => numbers.reduce((total, number) => total + number, 0);

/** More accepted files than these would push everything else off the screen. */
const ACCEPTED_SHOWN = 3;

function Incoming(props: {
  waiting: Waiting[];
  direct: Direct;
  byHand: boolean;
  onConnectAgain?: () => void;
  state: ServerState | null;
  onHandled: (id: string, how: Handled[string]) => void;
}) {
  const { waiting, direct, byHand, state, onHandled } = props;
  const [all, setAll] = useState(false);
  // What waits for an answer is never hidden.
  const extra = all ? [] : waiting.filter(({ asks }) => !asks).slice(ACCEPTED_SHOWN);
  return (
    <>
      <ul class="cards">
        {waiting
          .filter((item) => !extra.includes(item))
          .map((item) =>
            "direct" in item ? (
              <DirectCard
                key={item.key}
                transfer={item.direct}
                direct={direct}
                byHand={byHand}
                onConnectAgain={props.onConnectAgain}
              />
            ) : (
              state && (
                <ReadyCard
                  key={item.key}
                  transfer={item.ready}
                  state={state}
                  onDownload={() => onHandled(item.key, "downloaded")}
                  onLater={() => onHandled(item.key, "later")}
                />
              )
            ),
          )}
      </ul>
      {extra.length > 0 && (
        <button type="button" class="button quiet" onClick={() => setAll(true)}>
          Show {extra.length} more
        </button>
      )}
    </>
  );
}

const sameRecipient = (a: Recipient, b: Recipient) =>
  a.kind === b.kind && (a.kind !== "device" || b.kind !== "device" || a.id === b.id);

function Transfers(props: {
  session: Session | null;
  direct: Direct;
  directSends: ReturnType<typeof useDirectSends>;
  targets: Target[];
  shownTargets: Target[];
  section: Ref<HTMLElement>;
  saveDir: string | null;
  connectsByHand: boolean;
  /** Shown at the top of the page, and not here again. */
  waiting: Waiting[];
  handled: Handled;
  onHandled: (id: string, how: Handled[string]) => void;
  /** Connects first. Only where people do that by hand. */
  onSendAgain?: (transfer: DirectTransfer, to?: string) => void;
  onConnectAgain?: () => void;
}) {
  const { session, direct, directSends, saveDir, waiting, handled, onHandled } = props;
  const state = session?.state ?? null;
  const uploads = session?.uploads ?? [];
  const uploading = new Set(uploads.map((upload) => upload.transfer?.id));
  const atTop = new Set(waiting.map(({ key }) => key));
  // The computer may list a transfer before its answer tells this page the id.
  const isBeginning = ({ sender, complete, recipient, files, size }: Transfer) =>
    sender === state?.me.id &&
    !complete &&
    uploads.some(
      (upload) =>
        !upload.transfer &&
        upload.status !== "failed" &&
        sameRecipient(upload.recipient, recipient) &&
        upload.files.length === files &&
        upload.size === size,
    );
  const others = (state?.transfers ?? []).filter(
    (transfer) => !uploading.has(transfer.id) && !atTop.has(transfer.id) && !isBeginning(transfer),
  );
  const directTransfers = direct.state.transfers.filter(({ id }) => !atTop.has(id));

  const spoken = new Map(waiting.map(({ key, text }) => [key, text]));
  for (const transfer of directTransfers) {
    spoken.set(transfer.id, `${transfer.label}: ${directStatus(transfer)}`);
  }
  if (state) {
    for (const upload of uploads) {
      const label = upload.transfer?.label ?? "";
      spoken.set(upload.key, `${label}: ${uploadStatus(upload, state, saveDir)}`);
    }
    for (const gone of session?.gone ?? []) {
      const { id, label } = gone.transfer;
      spoken.set(id, `${label}: ${goneText(gone, state.computer, saveDir)}`);
    }
    for (const transfer of others) {
      const { id, label, complete } = transfer;
      if (transfer.sender === state.me.id) continue;
      // As it was at the top of the page, so that moving it is no news.
      const arrived = handled[id] ? sentYou(transfer, state) : `${label}: ready`;
      spoken.set(id, complete ? arrived : `${label}: ${arrivingStatus(transfer, state)}`);
    }
  }

  const cards = [
    ...directTransfers.map((transfer) => ({
      key: transfer.id,
      created: Number.MAX_VALUE,
      card: (
        <DirectCard
          key={transfer.id}
          transfer={transfer}
          direct={direct}
          byHand={props.connectsByHand}
          onSendAgain={props.onSendAgain}
          onConnectAgain={props.onConnectAgain}
        />
      ),
    })),
    ...direct.state.stored.map((stored) => ({
      key: stored.id,
      created: stored.updated,
      card: <StoredCard key={stored.id} stored={stored} direct={direct} />,
    })),
    ...directSends.unfinished.map((unfinished) => ({
      key: unfinished.id,
      created: Number.MAX_VALUE,
      card: (
        <UnfinishedSendCard
          key={unfinished.id}
          unfinished={unfinished}
          targets={props.targets}
          shownTargets={props.shownTargets}
          inServerMode={state !== null}
          connectsByHand={props.connectsByHand}
          onSend={directSends.send}
          onForget={() => directSends.forget(unfinished.id)}
        />
      ),
    })),
    ...(session && state
      ? [
          ...uploads.map((upload) => ({
            key: upload.key,
            created: Number.MAX_VALUE,
            card: (
              <UploadCard
                key={upload.key}
                upload={upload}
                session={session}
                state={state}
                saveDir={saveDir}
              />
            ),
          })),
          // With the same key, so that it stays where it was.
          ...session.gone.map((gone) => ({
            key: gone.transfer.id,
            created: gone.transfer.created,
            card: (
              <GoneCard
                key={gone.transfer.id}
                gone={gone}
                computer={state.computer}
                saveDir={saveDir}
                onRemove={() => session.dismissGone(gone.transfer.id)}
              />
            ),
          })),
          ...others.map((transfer) => ({
            key: transfer.id,
            created: transfer.created,
            card: (
              <ServerTransferCard
                key={transfer.id}
                transfer={transfer}
                session={session}
                state={state}
                saveDir={saveDir}
                downloaded={handled[transfer.id] === "downloaded"}
                onDownload={() => onHandled(transfer.id, "downloaded")}
              />
            ),
          })),
        ]
      : []),
  ];
  const order = useRef<string[]>([]);
  order.current = newestFirst(order.current, cards);
  const byKey = new Map(cards.map(({ key, card }) => [key, card]));
  return (
    <section ref={props.section} class="transfers" aria-label="Transfers" tabIndex={-1}>
      <h2>Transfers</h2>
      <Announcer spoken={spoken} />
      {cards.length === 0 && (
        <div class="empty">
          <p class="empty-title">Nothing here yet.</p>
          <p>Files you send, and files others send you, show up here.</p>
        </div>
      )}
      <ul class="cards">{order.current.map((key) => byKey.get(key))}</ul>
    </section>
  );
}

/** Reads new and changed statuses aloud, but not every step of the progress. */
function Announcer({ spoken }: { spoken: Map<string, string> }) {
  const before = useRef(spoken);
  const [text, setText] = useState("");
  useEffect(() => {
    const news = [...spoken].filter(([key, value]) => before.current.get(key) !== value);
    before.current = spoken;
    if (news.length > 0) setText(news.map(([, value]) => value).join(". "));
  });
  return (
    <p class="visually-hidden" role="status">
      {text}
    </p>
  );
}
