import { ChunkSender } from "./chunk-sender";
import type { OutgoingFile } from "./index";
import { forgetKey, keepKey } from "./kept-keys";
import type { ControlStream } from "./link";
import {
  type Accept,
  type Control,
  checkMissing,
  missingBytes,
  type ReconnectKey,
} from "./messages";
import { randomId } from "./random";
import { isSameSecret } from "./secret";
import { type End, prove, Session } from "./session";

/** How long to look for a device that maybe never accepted. */
const GIVE_UP_AFTER = 20_000;

export class Sending extends Session {
  readonly direction = "send";
  private reconnectKey = newKey();
  /** The connection on which the key itself is told. On later ones it is only proven. */
  private first: ControlStream | null = null;
  /** The key is from before this page was reloaded. */
  private continues = false;
  private accepted = false;
  private givingUp: ReturnType<typeof setTimeout> | undefined;
  private chunks: ChunkSender | null = null;
  /** What the receiver already had when this connection opened. */
  private before = 0;

  constructor(
    id: string,
    peer: { id: string; name: string },
    private readonly outgoing: OutgoingFile[],
    /** The hash of the file list. */
    readonly transfer: string,
    private readonly device: string,
    changed: () => void,
  ) {
    super(id, peer, describe(outgoing), outgoing.map(toMeta), changed);
  }

  /** Set while the other device should be looked for. */
  get searchTag(): string | null {
    return this.stage === "reconnecting" ? this.reconnectKey.tag : null;
  }

  /** The other device knows this key from before the reload. */
  continueWith(key: ReconnectKey): void {
    this.reconnectKey = key;
    this.continues = true;
  }

  /** The other device has ended what was before the reload, so it has to be asked anew. */
  get asksAnew(): boolean {
    return this.stage === "connecting";
  }

  async attach(control: ControlStream): Promise<void> {
    if (this.ended) {
      control.send({ type: "cancel" });
      control.close();
      return;
    }
    clearTimeout(this.givingUp);
    if (!this.continues) this.first ??= control;
    const { device, transfer, label, files, reconnectKey } = this;
    const introduction =
      control === this.first
        ? { reconnect: reconnectKey }
        : { proof: await prove(reconnectKey.secret, "sender", control) };
    control.send({ type: "offer", device, transfer, label, files, ...introduction });
    this.setStage("waiting");
    await this.converse(control);
  }

  submitPin(pin: string): void {
    if (this.stage !== "pinNeeded") return;
    this.control?.send({ type: "pin", pin });
    this.setStage("waiting");
  }

  protected handle(message: Control): void {
    switch (message.type) {
      case "pinNeeded":
        this.setStage("pinNeeded", message.wrong ? "That PIN is not right. Try again." : null);
        break;
      case "accept":
        if (this.control && this.stage === "waiting")
          this.background(this.start(this.control, message));
        break;
      case "stored":
        this.chunks?.confirm(message.bytes);
        this.transferred = this.before + message.bytes;
        break;
      case "resend":
        this.chunks?.resend(message.file, message.chunk);
        break;
      case "done":
        this.transferred = this.size;
        this.end("done");
        break;
      case "decline":
        this.end("declined");
        break;
      case "cancel":
        if (this.continues && !this.accepted) this.startAnew();
        else this.end("cancelled");
        break;
      case "pause":
      case "resume":
        this.setPaused(message.type === "pause");
        break;
    }
  }

  protected lost(): void {
    this.setStage("reconnecting");
    if (this.accepted) return;
    this.givingUp = setTimeout(() => {
      if (this.stage !== "reconnecting") return;
      this.end("failed", `The connection to ${this.peer.name} was lost. Send again.`);
    }, GIVE_UP_AFTER);
  }

  protected override setPaused(paused: boolean): void {
    this.chunks?.setPaused(paused);
    super.setPaused(paused);
  }

  protected override end(stage: End, message?: string): void {
    forgetKey(this.reconnectKey);
    super.end(stage, message);
  }

  protected override hangUp(): void {
    this.chunks?.stop();
    this.chunks = null;
    super.hangUp();
  }

  private startAnew(): void {
    forgetKey(this.reconnectKey);
    this.reconnectKey = newKey();
    this.continues = false;
    this.hangUp();
    this.setStage("connecting");
  }

  private async start(control: ControlStream, accept: Accept): Promise<void> {
    if (control !== this.first) {
      const expected = await prove(this.reconnectKey.secret, "receiver", control);
      if (this.control !== control) return;
      if (!isSameSecret(accept.proof ?? "", expected)) {
        this.hangUp();
        this.lost();
        return;
      }
    }
    checkMissing(accept.missing, this.files);
    this.accepted = true;
    this.reconnectKey = accept.reconnect; // an earlier version of the page has its own
    keepKey(this.transfer, this.reconnectKey);
    this.before = this.size - missingBytes(accept.missing, this.files);
    this.transferred = this.before;
    this.setStage("active");
    if (this.paused) control.send({ type: "pause" });
    this.chunks = new ChunkSender(
      control.link,
      this.outgoing.map(({ file }) => file),
      accept.missing,
    );
    this.chunks.setPaused(this.paused);
    await this.chunks.run();
  }
}

function newKey(): ReconnectKey {
  return { tag: randomId(), secret: randomId() };
}

function toMeta({ path, file }: OutgoingFile) {
  return { path, size: file.size, modified: file.lastModified };
}

function describe(files: OutgoingFile[]): string {
  const tops = new Set(files.map(({ path }) => path.split("/")[0]));
  const [first] = tops;
  return tops.size === 1 ? `${first}` : `${first} and ${tops.size - 1} more`;
}
