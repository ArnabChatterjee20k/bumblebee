import { useId, useState } from "preact/hooks";
import type { Credentials } from "./api";
import { MAX_NAME } from "./device-name";
import { errorText } from "./ui";

/** Shown when this device is not known to the computer yet. */
export function Pairing(props: {
  computer: string;
  pinRequired: boolean;
  name: string;
  problem: string | null;
  /** Why this shows although the device was connected before. */
  notice: string | null;
  onPair: (name: string, credentials: Credentials) => Promise<void>;
}) {
  const [name, setName] = useState(props.name);
  const [pin, setPin] = useState("");
  const [problem, setProblem] = useState(props.problem);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const submit = async (event: Event) => {
    event.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      await props.onPair(name.trim(), props.pinRequired ? { pin: pin.trim() } : {});
    } catch (error) {
      setProblem(errorText(error));
    }
    setBusy(false);
  };
  return (
    <main class="pairing">
      <img class="pairing-bee" src={`${import.meta.env.BASE_URL}icon.svg`} alt="" />
      <h1>
        Connect to <span class="untrusted">{props.computer}</span>
      </h1>
      {props.notice ? (
        <p class="untrusted notice" role="status">
          {props.notice}
        </p>
      ) : (
        <p>Send files and folders between your devices on this Wi-Fi.</p>
      )}
      <form onSubmit={submit}>
        <label for={`${id}-name`}>This device’s name</label>
        <input
          id={`${id}-name`}
          value={name}
          required
          maxLength={MAX_NAME}
          autocomplete="off"
          onInput={(event) => setName(event.currentTarget.value)}
        />
        {props.pinRequired && (
          <>
            <label for={`${id}-pin`}>PIN</label>
            <p class="hint" id={`${id}-hint`}>
              It’s in the window where bumblebee runs on {props.computer}, and under “Add device”
              there.
            </p>
            <input
              id={`${id}-pin`}
              class="pin-input"
              value={pin}
              required
              maxLength={12}
              autocomplete="off"
              autocapitalize="off"
              // In lower case it would be set as a property, where the text "off" means on.
              autoCorrect="off"
              spellcheck={false}
              aria-describedby={`${id}-hint ${id}-problem`}
              aria-invalid={problem !== null}
              onInput={(event) => setPin(event.currentTarget.value)}
            />
          </>
        )}
        <p class="result error" id={`${id}-problem`} role="alert">
          {problem}
        </p>
        <button type="submit" class="button primary" disabled={busy}>
          {busy ? "Connecting…" : "Connect"}
        </button>
      </form>
    </main>
  );
}
