import { useEffect, useState } from "preact/hooks";
import { forgetDevice, type ServerState, type Settings, setPin } from "./api";
import { MAX_NAME } from "./device-name";
import type { Direct } from "./direct";
import { forgetKnown } from "./known-devices";
import type { Session } from "./session";
import { ConfirmButton, Dialog, errorText, FieldForm } from "./ui";

const MIN_PIN = 4;
const MAX_PIN = 12;

function checkPin(pin: string): string {
  if (pin.length < MIN_PIN) throw new Error(`Use at least ${MIN_PIN} characters.`);
  return pin;
}

export function SettingsDialog(props: {
  session: Session | null;
  direct: Direct;
  name: string;
  settings: Settings | null;
  /** Whether devices find each other again by themselves. */
  remembers: boolean;
  /** Of the program or the page, when known. */
  version: string | null;
  onRename: (name: string) => Promise<void>;
  onSettings: (settings: Settings) => void;
  onClose: () => void;
}) {
  const { session, direct, settings } = props;
  const state = session?.state ?? null;
  return (
    <Dialog title="Settings" onClose={props.onClose}>
      <FieldForm
        label="This device’s name"
        value={props.name}
        action="Save"
        done="Saved"
        maxLength={MAX_NAME}
        onSubmit={props.onRename}
      />
      {state && settings && (
        <PinSetting
          label={`PIN to connect to ${state.computer}`}
          hint="New devices have to enter it, and those that came without one. The others stay connected."
          offHint="Anyone on this Wi-Fi can connect."
          pin={settings.pin}
          onChange={async (pin) => props.onSettings(await setPin(pin))}
        />
      )}
      <ReceivePin direct={direct} />
      {session && state?.me.owner && <ConnectedDevices session={session} state={state} />}
      {!session && props.remembers && <RememberedDevices direct={direct} />}
      {props.version && <p class="hint">Version {props.version}</p>}
    </Dialog>
  );
}

function PinSetting(props: {
  label: string;
  hint: string;
  offHint: string;
  /** In place of the hints. */
  state?: string;
  pin: string | null;
  onChange: (pin: string | null) => Promise<void>;
}) {
  const [problem, setProblem] = useState<string | null>(null);
  const turnOff = () => {
    setProblem(null);
    props.onChange(null).catch((error) => setProblem(errorText(error)));
  };
  return (
    <section class="pin-setting">
      <FieldForm
        key={props.pin}
        label={props.label}
        hint={props.state ?? (props.pin ? props.hint : `Off. ${props.offHint}`)}
        value={props.pin ?? ""}
        action={props.pin ? "Change" : "Turn on"}
        maxLength={MAX_PIN}
        exact
        onSubmit={(pin) => props.onChange(checkPin(pin))}
      />
      {props.pin && (
        <button type="button" class="button quiet flush" onClick={turnOff}>
          Turn off PIN
        </button>
      )}
      {problem && (
        <p class="error" role="alert">
          {problem}
        </p>
      )}
    </section>
  );
}

function ReceivePin({ direct }: { direct: Direct }) {
  const [pin, setPin] = useState<string | null>(null);
  const [isUnreadable, setUnreadable] = useState(false);
  const { warning, lost } = direct.state;
  useEffect(() => {
    direct.getReceivePin().then(
      (stored) => {
        setPin(stored);
        setUnreadable(false);
      },
      () => setUnreadable(true),
    );
  }, [direct, warning, lost]); // what is stored may be gone, or readable again
  return (
    <PinSetting
      label="PIN to send to this device directly"
      hint="You are still asked before anything is saved."
      offHint="You are asked before anything is saved."
      state={
        isUnreadable
          ? "It can’t be read right now. Until then, nobody can send to this device directly."
          : undefined
      }
      pin={pin}
      onChange={async (changed) => {
        await direct.setReceivePin(changed);
        setPin(changed);
        setUnreadable(false);
      }}
    />
  );
}

function ConnectedDevices({ session, state }: { session: Session; state: ServerState }) {
  const [problem, setProblem] = useState<string | null>(null);
  const others = state.devices.filter(({ id }) => id !== state.me.id);
  const forget = (id: string) =>
    forgetDevice(id)
      .then(() => {
        setProblem(null);
        return session.refresh();
      })
      .catch((error) => setProblem(errorText(error)));
  return (
    <DeviceRows
      title="Connected devices"
      empty="No other devices yet."
      devices={others}
      forgetting="It has to connect again. Files that it left for others or that wait for it are deleted. Saved files stay."
      problem={problem}
      onForget={forget}
    />
  );
}

function RememberedDevices({ direct }: { direct: Direct }) {
  const [problem, setProblem] = useState<string | null>(null);
  const forget = (id: string) => {
    const name = direct.state.peers.find((peer) => peer.id === id)?.name;
    direct.unpair(id).then(
      () => {
        if (name) forgetKnown(name);
        setProblem(null);
      },
      (error) => setProblem(errorText(error)),
    );
  };
  return (
    <DeviceRows
      title="Remembered devices"
      empty="None are here right now."
      devices={direct.state.peers.filter(({ paired }) => paired)}
      problem={problem}
      onForget={forget}
    />
  );
}

const DeviceRows = (props: {
  title: string;
  empty: string;
  devices: { id: string; name: string }[];
  /** What else forgetting one does. */
  forgetting?: string;
  problem: string | null;
  onForget: (id: string) => void;
}) => (
  <section>
    <h3>{props.title}</h3>
    {props.devices.length === 0 && <p class="hint">{props.empty}</p>}
    <ul class="rows">
      {props.devices.map(({ id, name }) => (
        <li key={id} aria-label={name}>
          <span class="untrusted">{name}</span>
          <ConfirmButton
            label="Forget"
            question="Forget it?"
            explanation={props.forgetting}
            onConfirm={() => props.onForget(id)}
          />
        </li>
      ))}
    </ul>
    {props.problem && (
      <p class="error" role="alert">
        {props.problem}
      </p>
    )}
  </section>
);
