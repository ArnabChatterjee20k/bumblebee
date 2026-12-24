import type { ComponentChildren, Ref } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { AddDevice } from "./add-device";
import { getSettings, type Recipient, type ServerState, type Settings, type Transfer } from "./api";
import type { Direct, Peer } from "./direct";
import {
  DirectCard,
  directActive,
  directStatus,
  StoredCard,
  UnfinishedSendCard,
} from "./direct-transfers";
import { goneText } from "./gone";
import { type Handled, useHandled } from "./handled";
import { Icon } from "./icons";
import { sentYou, useIncoming, type Waiting, waitingFiles } from "./incoming";
import { useKnownDevices } from "./known-devices";
import { newestFirst } from "./newest-first";
import { useChanges } from "./observable";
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
import { listTargets, ownName, type Target } from "./targets";
import { errorText } from "./ui";
import { useDirectSends } from "./unfinished-sends";

export function Home(props: {
  /** null when the server only introduces devices to each other. */
  session: Session | null;
  direct: Direct;
  name: string;
  onRename: (name: string) => Promise<void>;
  /** Something to say about the name of this device. */
  nameNote?: ComponentChildren;
  /** On the page without a server, where people connect devices by hand and none are remembered. */
  byHand?: {
    connect: () => void;
    chooseFor: { current: ((peer: Peer) => void) | null };
  };
}) {
  const { session, direct, name, byHand } = props;
  useChanges(session);
  useChanges(direct);
  useKnownDevices(direct.state.peers);
  const [open, setOpen] = useState<"add" | "settings" | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [settingsProblem, setSettingsProblem] = useState<string | null>(null);
  const isOwner = session?.state?.me.owner ?? false;
  useEffect(() => {
    if (!isOwner) return;
    setSettingsProblem(null);
    getSettings().then(setSettings, (error) => setSettingsProblem(errorText(error)));
  }, [isOwner, open]);

  const isSending =
    session?.uploads.some((upload) => upload.active || upload.status === "paused") ||
    direct.state.transfers.some(
      (transfer) => directActive(transfer) && transfer.status !== "waiting",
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
        directActive(transfer) && !["waiting", "pinNeeded", "paused"].includes(transfer.status),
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
  const title = asking[0] ? `(${asking.length}) ${asking[0].text}` : "bumblebee";
  useEffect(() => {
    document.title = title;
    return () => {
      document.title = "bumblebee";
    };
  }, [title]);

  const close = () => setOpen(null);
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
          <button type="button" class="button" onClick={byHand?.connect ?? (() => setOpen("add"))}>
            <Icon name="add" />
            Add device
          </button>
          <button
            type="button"
            class="icon-button"
            aria-label="Settings"
            onClick={() => setOpen("settings")}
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
          <section ref={incoming.section} class="incoming" aria-label="For you" tabIndex={-1}>
            <h2>For you</h2>
            <Incoming
              waiting={incoming.shown}
              direct={direct}
              state={session?.state ?? null}
              onHandled={handle}
            />
          </section>
        )}
        <div class="sending">
          <SendPanel
            session={session}
            peers={peers.shown}
            onSendDirectly={directSends.send}
            chooseFor={byHand?.chooseFor}
          />
          <p class="own-name">
            Others see this device as{" "}
            <strong>{session?.state ? ownName(session.state) : name}</strong>
          </p>
          {props.nameNote}
        </div>
        <Transfers
          session={session}
          direct={direct}
          directSends={directSends}
          targets={targets}
          shownTargets={listTargets(session?.state ?? null, peers.shown)}
          section={incoming.below}
          saveDir={settings?.saveDir ?? null}
          connectsByHand={byHand !== undefined}
          waiting={waiting}
          handled={handled}
          onHandled={handle}
        />
      </main>
      {open === "add" && (
        <AddDevice
          session={session}
          direct={direct}
          settings={settings}
          settingsProblem={settingsProblem}
          onClose={close}
        />
      )}
      {open === "settings" && (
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

const sum = (numbers: number[]) => numbers.reduce((total, number) => total + number, 0);

/** More accepted files than these would push everything else off the screen. */
const ACCEPTED_SHOWN = 3;

function Incoming(props: {
  waiting: Waiting[];
  direct: Direct;
  state: ServerState | null;
  onHandled: (id: string, how: Handled[string]) => void;
}) {
  const { waiting, direct, state, onHandled } = props;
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
              <DirectCard key={item.key} transfer={item.direct} direct={direct} />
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
      card: <DirectCard key={transfer.id} transfer={transfer} direct={direct} />,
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
