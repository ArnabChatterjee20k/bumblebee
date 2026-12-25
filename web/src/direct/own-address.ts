/** To show while the browser asks. */
export const WHY_CAMERA =
  "Allow the camera when the browser asks. Without it the browser hides this device’s address, and devices on a phone’s hotspot may not find each other. Nothing is recorded.";

/** Without permission for the camera the browser hides them, see below. */
export const NO_ADDRESS =
  "The devices could not find each other. The browser hides their addresses as long as this page may not use the camera. Allow the camera for this page in the browser’s settings, on this device or the other one. Both have to be on the same Wi-Fi, or one on the hotspot of the other.";

export const UNREACHABLE =
  "The devices could not reach each other. Check that both are on the same Wi-Fi, or one on the hotspot of the other. If the browser asks whether this page may reach devices on your network, allow it. Some networks, like guest Wi-Fi, stop devices from talking to each other.";

/** Said before that is certain. */
export const slowText = (name: string) =>
  `Waiting for ${name} to answer. Its screen has to be on, with this page in front.`;

/** Nothing is known to be wrong with the network, so this doesn't talk about it. */
export class SilentError extends Error {
  constructor(name: string) {
    super(
      `${name} doesn’t answer. Its screen may be off, or the page closed. Look there, then connect again.`,
    );
  }
}

/**
 * Does something that needs the addresses of this device, and tells it whether they stay hidden
 * because the person did not allow the camera.
 * Without permission for the camera, browsers tell a page only the address towards the internet,
 * behind a name that others can't look up on every network. A phone that makes a hotspot then never
 * tells the address its guests could reach. It is enough when one of two devices knows its own.
 */
export async function withOwnAddress<T>(
  work: (isHidden: boolean) => Promise<T>,
  onAsk: () => void = () => {},
): Promise<T> {
  if (!(await isAddressHidden())) return work(false);
  onAsk();
  const camera = new CameraQuestion();
  try {
    return await work(!(await camera.answered));
  } finally {
    camera.end();
  }
}

/** False on plain http too, where nobody can be asked. */
export async function isAddressHidden(): Promise<boolean> {
  if (!navigator.mediaDevices) return false;
  try {
    const { state } = await navigator.permissions.query({ name: "camera" });
    return state !== "granted";
  } catch {
    return true; // this browser can't say
  }
}

/** Asks for the camera, and keeps it on: Firefox and Safari hide the addresses again without. */
export class CameraQuestion {
  /** Null while the question is open. */
  isAllowed: boolean | null = null;
  readonly answered: Promise<boolean>;
  private camera: MediaStream | null = null;
  private isOver = false;

  constructor() {
    this.answered = this.ask();
  }

  /** Turns the camera off, also when the answer comes later. */
  end(): void {
    this.isOver = true;
    for (const track of this.camera?.getTracks() ?? []) track.stop();
  }

  private async ask(): Promise<boolean> {
    this.camera = await navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "environment" } })
      .catch(() => null); // no camera, or not allowed
    if (this.isOver) this.end();
    this.isAllowed = this.camera !== null;
    return this.isAllowed;
  }
}
