import { detailsOf } from "../file-details";
import { CheckNumber } from "./check-number";
import { ChunkSender } from "./chunk-sender";
import type { OutgoingFile } from "./index";
import type { ControlStream } from "./link";
import {
  type Accept,
  type Cancel,
  type Control,
  checkMissing,
  missingBytes,
  ProtocolError,
  type Reason,
  type ReconnectKey,
} from "./messages";
import { CameraQuestion, SilentError, WHY_CAMERA } from "./own-address";
import { randomId } from "./random";
import { isSameSecret } from "./secret";
import { type End, prove, Session } from "./session";
import { hasSpaceFor } from "./space";
import type { Store } from "./store";
import { within } from "./within";

/** How long to look for a device that maybe never accepted. */
const GIVE_UP_AFTER = 20_000;
/** How long to look for a device that should hear of the end. */
const TELL_FOR = 60 * 60 * 1000;
/** The page answers this by itself, without the person. */
const PROOF_TIMEOUT = 10_000;
/** Time for the other page to tell its part of the check number. */
const NUMBER_TIME = 3000;

export class Sending extends Session {
  readonly direction = "send";
  override isForgotten = false;
  private reconnectKey: ReconnectKey = { tag: randomId(), secret: randomId() };
  /** The connection on which the key itself is told. On later ones it is only proven. */
  private first: ControlStream | null = null;
  /** From an earlier try. It proves that this is the same device. */
  private earlierKey: ReconnectKey | null = null;
  private accepted = false;
  /** One for all connections, or someone in between could go on until it suits. */
  private number: CheckNumber | null = null;
  private numberOverdue = false;
  /** Ended on this side. The connection may have been lost by then, without anyone knowing yet. */
  private untold = false;
  private endedAt = 0;
  private givingUp: ReturnType<typeof setTimeout> | undefined;
  private chunks: ChunkSender | null = null;
  private camera: CameraQuestion | null = null;
  /** What the receiver already had when this connection opened. */
  private before = 0;

  constructor(
    id: string,
    peer: { id: string; name: string },
    readonly outgoing: OutgoingFile[],
    /** The hash of the file list. */
    readonly transfer: string,
    private readonly device: string,
    private readonly store: Store,
    changed: () => void,
  ) {
    super(id, peer, describe(outgoing), outgoing.map(detailsOf), changed);
  }

  protected get numberMissing() {
    return this.numberOverdue && this.checkNumber === null;
  }

  /** Set while the other device should be looked for. */
  get searchTag(): string | null {
    const tells = this.untold && Date.now() - this.endedAt < TELL_FOR;
    return this.stage === "reconnecting" || tells ? this.reconnectKey.tag : null;
  }

  /** The other device knows this key from an earlier try at the same files. */
  continueWith(key: ReconnectKey): void {
    this.earlierKey = key;
  }

  /** False when the device could not prove that it is the receiver. Otherwise ends with the talk. */
  async attach(control: ControlStream, peer = this.peer): Promise<boolean> {
    this.first ??= control;
    const isFirst = control === this.first;
    if (!isFirst && !(await this.isReceiver(control).catch(() => false))) {
      control.close();
      if (this.stage === "reconnecting") this.setStage("reconnecting", notKnown(this.peer.name));
      return false;
    }
    clearTimeout(this.givingUp);
    this.peer = peer;
    const { device, transfer, label, files } = this;
    const known = isFirst ? this.earlierKey : null;
    const proof = known ? await prove(known.secret, "sender", control) : undefined;
    const reconnect = isFirst ? this.reconnectKey : undefined;
    // Kept before it is told, so the other device never knows a key that is lost here.
    // Nor with an id that is lost: what arrives is named after it, so the key would not fit later.
    if (reconnect && !this.isForgotten)
      await this.store.keepSendingKey(transfer, reconnect).catch(() => {
        this.isForgotten = true;
      });
    if (this.ended && !this.untold) {
      control.close();
      return true;
    }
    if (isFirst) this.number = new CheckNumber(control);
    const commitment = isFirst ? await this.number?.commitment : undefined;
    const offer = { type: "offer", device, transfer, label, files, reconnect, proof } as const;
    if (this.ended) {
      control.send(offer);
      control.send({ type: "cancel" });
      control.close();
      this.untold = false;
      return true;
    }
    control.send({ ...offer, commitment });
    this.setStage("waiting");
    const late = setTimeout(() => this.missNumber(control), NUMBER_TIME);
    await this.converse(control).finally(() => clearTimeout(late));
    return true;
  }

  /** What it waits for while it connects for the first time. */
  explain(message: string | null): void {
    if (this.stage === "connecting") this.setStage("connecting", message);
  }

  /** Says why until the person has answered. */
  askForCamera(): CameraQuestion {
    this.explain(WHY_CAMERA);
    this.camera = new CameraQuestion();
    this.camera.answered.then(() => this.explain(null));
    return this.camera;
  }

  submitPin(pin: string): void {
    if (this.stage !== "pinNeeded") return;
    this.control?.send({ type: "pin", pin });
    this.setStage("waiting");
  }

  override cancel(): void {
    this.tellLater();
    super.cancel();
  }

  /** A new try goes on with it, so nobody should hear later that it was cancelled. */
  replace(): void {
    this.cancel();
    this.untold = false;
  }

  override fail(error: unknown): void {
    if (this.stage === "connecting") {
      this.unsent = error instanceof SilentError ? "silent" : "unreached";
    }
    this.tellLater();
    super.fail(error);
  }

  protected handle(message: Control): void {
    switch (message.type) {
      case "random":
        if (!this.number || this.control !== this.first) throw new ProtocolError();
        this.background(this.showNumber(this.number.finish(message.part)));
        break;
      case "pinNeeded":
        this.setStage("pinNeeded", message.wrong ? "That PIN is not right. Try again." : null);
        break;
      case "accept":
        if (this.control && this.stage === "waiting") {
          this.missNumber(this.control);
          this.background(this.start(this.control, message));
        }
        break;
      case "stored":
        this.message = message.waits ? waitsForSpace(this.peer.name) : null;
        this.changed();
        if (this.stage !== "active") break; // it only waits, and `before` may be from an earlier try
        this.chunks?.confirm(message.bytes);
        this.transferred = this.before + message.bytes;
        break;
      case "resend":
        this.chunks?.resend(message.file, message.chunk);
        break;
      case "done":
        if (this.stage !== "active") throw new ProtocolError();
        this.transferred = this.size;
        this.end("done");
        break;
      case "decline":
        this.end("declined");
        break;
      case "cancel":
        // An earlier version of the page does this when it has ended the earlier try.
        if (!this.accepted && !message.reason) this.forget(this.earlierKey);
        if (message.reason) this.end("failed", this.explainCancel(message.reason, message));
        else this.end("cancelled");
        break;
      case "pause":
      case "resume":
        this.setPaused(message.type === "pause");
        break;
    }
  }

  private explainCancel(reason: Reason, { needed, space }: Cancel): string {
    const { name } = this.peer;
    if (needed === undefined || space === undefined) return explain[reason](name);
    return `${hasSpaceFor({ needed, space }, name)} The page there says what helps. Or send fewer files at once.`;
  }

  protected lost(): void {
    this.setStage("reconnecting");
    if (this.accepted) return;
    this.givingUp = setTimeout(() => {
      if (this.stage !== "reconnecting") return;
      this.unsent = "lost";
      this.end("failed", `The connection to ${this.peer.name} was lost. Send again.`);
    }, GIVE_UP_AFTER);
  }

  protected override setPaused(paused: boolean): void {
    this.chunks?.setPaused(paused);
    super.setPaused(paused);
  }

  protected override end(stage: End, message?: string): void {
    this.camera?.end();
    // Otherwise it can go on later, from what the other device has.
    if (stage === "done") this.forget(this.reconnectKey, this.earlierKey);
    super.end(stage, message);
  }

  protected override hangUp(): void {
    this.chunks?.stop();
    this.chunks = null;
    super.hangUp();
  }

  /** The other page answers without the person, so by now it should have told its part. */
  private missNumber(control: ControlStream): void {
    if (this.control !== control || this.number?.isTold) return;
    this.numberOverdue = true;
    this.changed();
  }

  private async showNumber(number: Promise<string>): Promise<void> {
    this.checkNumber = await number;
    this.changed();
  }

  private tellLater(): void {
    if (this.ended || !this.accepted) return;
    this.untold = true;
    this.endedAt = Date.now();
  }

  private forget(...keys: (ReconnectKey | null)[]): void {
    for (const key of keys) if (key) this.store.forgetSendingKey(key.tag).catch(() => {});
  }

  /** Any device can say that it knows the tag. Only the one that knows the secret is believed. */
  private async isReceiver(control: ControlStream): Promise<boolean> {
    const { secret } = this.reconnectKey;
    const expected = await prove(secret, "receiver", control);
    control.send({ type: "known", proof: await prove(secret, "sender", control) });
    const answer = await within(PROOF_TIMEOUT, control.next());
    return answer?.type === "known" && isSameSecret(answer.proof, expected);
  }

  private async start(control: ControlStream, accept: Accept): Promise<void> {
    checkMissing(accept.missing, this.files);
    this.accepted = true;
    if (this.earlierKey?.tag !== accept.reconnect.tag) this.forget(this.earlierKey);
    this.reconnectKey = accept.reconnect; // an earlier version of the page has its own
    this.before = this.size - missingBytes(accept.missing, this.files);
    this.transferred = this.before;
    this.setStage("active");
    if (this.paused) control.send({ type: "pause" });
    this.chunks = new ChunkSender(
      control.link,
      this.outgoing.map(({ file }, i) => ({ file, size: this.files[i]?.size ?? 0 })),
      accept.missing,
    );
    this.chunks.setPaused(this.paused);
    await this.chunks.run();
  }
}

const explain: Record<Reason, (name: string) => string> = {
  full: (name) =>
    `${name} doesn’t have enough space for this. The page there says what helps. Or send fewer files at once.`,
  storage: (name) =>
    `${name} can’t store anything right now. Its disk may be full: free some up there and send the same files again.`,
  tries: (name) =>
    `${name} takes no new files right now, because too many offers are waiting there or disappeared unanswered. The page there says more.`,
  unclear: (name) =>
    `${name} can’t take these files, because something about them is unclear. Send them as a zip. If that doesn’t help, reload the page on both devices once nothing else is being sent.`,
};

const waitsForSpace = (name: string) =>
  `${name} waits until its browser has freed some space. Then it goes on by itself.`;

const notKnown = (name: string) =>
  `Still looking for ${name}. If it doesn't come back, reload the page there.`;

function describe(files: OutgoingFile[]): string {
  const tops = new Set(files.map(({ path }) => path.split("/")[0]));
  const [first] = tops;
  return tops.size === 1 ? `${first}` : `${first} and ${tops.size - 1} more`;
}
