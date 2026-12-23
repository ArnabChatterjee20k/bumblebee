import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { AddDevice } from "./add-device";
import { getSettings, type Recipient, type Settings, type Transfer } from "./api";
import type { Direct } from "./direct";
import { DirectCard, directActive, directStatus } from "./direct-transfers";
import { Icon } from "./icons";
import { useChanges } from "./observable";
import { SendPanel } from "./send-panel";
import { ServerTransferCard, UploadCard, uploadStatus } from "./server-transfers";
import type { Session } from "./session";
import { SettingsDialog } from "./settings-dialog";
import { ownName } from "./targets";
import { errorText } from "./ui";

export function Home(props: {
  /** null when the server only introduces devices to each other. */
  session: Session | null;
  direct: Direct;
  name: string;
  onRename: (name: string) => Promise<void>;
  /** Something to say about the name of this device. */
  nameNote?: ComponentChildren;
}) {
  const { session, direct, name } = props;
  useChanges(session);
  useChanges(direct);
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

  const close = () => setOpen(null);
  return (
    <>
      <header class="top">
        <p class="brand">
          <img src="/icon.svg" alt="" />
          bumblebee
        </p>
        <div class="top-buttons">
          <button type="button" class="button" onClick={() => setOpen("add")}>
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
      {session?.reachable && session.state?.saveProblem && (
        <p class="banner" role="alert">
          {session.state.saveProblem}
        </p>
      )}
      <main class="home">
        <div>
          <SendPanel session={session} direct={direct} />
          <p class="own-name">
            Others see this device as{" "}
            <strong>{session?.state ? ownName(session.state) : name}</strong>
          </p>
          {props.nameNote}
        </div>
        <Transfers session={session} direct={direct} saveDir={settings?.saveDir ?? null} />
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
        <SettingsDialog {...props} settings={settings} onSettings={setSettings} onClose={close} />
      )}
    </>
  );
}

const sameRecipient = (a: Recipient, b: Recipient) =>
  a.kind === b.kind && (a.kind !== "device" || b.kind !== "device" || a.id === b.id);

function Transfers(props: { session: Session | null; direct: Direct; saveDir: string | null }) {
  const { session, direct, saveDir } = props;
  const state = session?.state ?? null;
  const uploads = session?.uploads ?? [];
  const uploading = new Set(uploads.map((upload) => upload.transfer?.id));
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
  const others = (state?.transfers ?? [])
    .filter((transfer) => !uploading.has(transfer.id) && !isBeginning(transfer))
    .sort((a, b) => b.created - a.created);
  const directTransfers = direct.state.transfers;

  const spoken = new Map<string, string>();
  for (const transfer of directTransfers) {
    spoken.set(transfer.id, `${transfer.label}: ${directStatus(transfer)}`);
  }
  if (state) {
    for (const upload of uploads) {
      const label = upload.transfer?.label ?? "";
      spoken.set(upload.key, `${label}: ${uploadStatus(upload, state, saveDir)}`);
    }
    for (const { id, sender, label, complete } of others) {
      if (sender !== state.me.id) {
        spoken.set(id, `${label}: ${complete ? "ready" : "on its way"}`);
      }
    }
  }

  const isEmpty = directTransfers.length + uploads.length + others.length === 0;
  return (
    <section class="transfers" aria-label="Transfers">
      <h2>Transfers</h2>
      <Announcer spoken={spoken} />
      {isEmpty && (
        <div class="empty">
          <p class="empty-title">Nothing here yet.</p>
          <p>Files you send, and files others send you, show up here.</p>
        </div>
      )}
      <ul class="cards">
        {directTransfers.map((transfer) => (
          <DirectCard key={transfer.id} transfer={transfer} direct={direct} />
        ))}
        {session &&
          state &&
          uploads.map((upload) => (
            <UploadCard
              key={upload.key}
              upload={upload}
              session={session}
              state={state}
              saveDir={saveDir}
            />
          ))}
        {session &&
          state &&
          others.map((transfer) => (
            <ServerTransferCard
              key={transfer.id}
              transfer={transfer}
              session={session}
              state={state}
              saveDir={saveDir}
            />
          ))}
      </ul>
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
