import { ChunkSender } from "./chunk-sender";
import type { OutgoingFile } from "./index";
import type { ControlStream } from "./link";
import {
  type Accept,
  type Control,
  checkMissing,
  missingBytes,
  type ReconnectKey,
} from "./messages";
import { prove, Session } from "./session";

export class Sending extends Session {
  readonly direction = "send";
  private reconnectKey: ReconnectKey | null = null;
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
    return this.stage === "reconnecting" ? (this.reconnectKey?.tag ?? null) : null;
  }

  async attach(control: ControlStream): Promise<void> {
    if (this.ended) {
      control.send({ type: "cancel" });
      control.close();
      return;
    }
    const proof = this.reconnectKey
      ? await prove(this.reconnectKey.secret, "sender", control)
      : undefined;
    const { device, transfer, label, files } = this;
    control.send({ type: "offer", device, transfer, label, files, proof });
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
        this.end("cancelled");
        break;
      case "pause":
      case "resume":
        this.setPaused(message.type === "pause");
        break;
    }
  }

  protected lost(): void {
    if (this.reconnectKey) this.setStage("reconnecting");
    else this.end("failed", `The connection to ${this.peer.name} was lost. Send again.`);
  }

  protected override setPaused(paused: boolean): void {
    this.chunks?.setPaused(paused);
    super.setPaused(paused);
  }

  protected override hangUp(): void {
    this.chunks?.stop();
    this.chunks = null;
    super.hangUp();
  }

  private async start(control: ControlStream, accept: Accept): Promise<void> {
    if (this.reconnectKey) {
      const expected = await prove(this.reconnectKey.secret, "receiver", control);
      if (this.control !== control) return;
      if (accept.proof !== expected) {
        this.hangUp();
        this.lost();
        return;
      }
    }
    checkMissing(accept.missing, this.files);
    this.reconnectKey = accept.reconnect;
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

function toMeta({ path, file }: OutgoingFile) {
  return { path, size: file.size, modified: file.lastModified };
}

function describe(files: OutgoingFile[]): string {
  const tops = new Set(files.map(({ path }) => path.split("/")[0]));
  const [first] = tops;
  return tops.size === 1 ? `${first}` : `${first} and ${tops.size - 1} more`;
}
