import { type FileMeta, hashText } from "../chunk";
import { SpeedMeter } from "../speed";
import { isBrowserError, isError } from "./errors";
import type { DirectStatus, DirectTransfer } from "./index";
import type { ControlStream } from "./link";
import type { Control, Reason } from "./messages";
import { PageFullError, type TooLarge } from "./space";
import { StorageError } from "./store";

type Stage = Exclude<DirectStatus, "paused">;
export type End = "done" | "declined" | "cancelled" | "failed";

/** One transfer as one of the two devices sees it. It outlives lost connections. */
export abstract class Session {
  abstract readonly direction: "send" | "receive";
  readonly size: number;
  protected stage: Stage = "connecting";
  protected transferred = 0;
  protected message: string | null = null;
  protected paused = false;
  /** What the other device should hear about the end. */
  protected reason: Reason | undefined;
  private tooLarge: TooLarge | undefined;
  /** The open connection, if any. */
  protected control: ControlStream | null = null;
  checkNumber: string | null = null;
  readonly arrivedFrom: { id: string; name: string } | null = null;
  readonly isForgotten: boolean = false;
  protected unsent: DirectTransfer["unsent"] = null;
  private readonly speed = new SpeedMeter();

  constructor(
    readonly id: string,
    public peer: { id: string; name: string },
    readonly label: string,
    protected readonly files: FileMeta[],
    protected readonly changed: () => void,
  ) {
    this.size = files.reduce((sum, file) => sum + file.size, 0);
  }

  get status(): DirectStatus {
    return this.stage === "active" && this.paused ? "paused" : this.stage;
  }

  get ended(): boolean {
    return ["done", "declined", "cancelled", "failed"].includes(this.stage);
  }

  get isConnected(): boolean {
    return this.control !== null;
  }

  /** The other page should have told its part of the number by now. */
  protected abstract get numberMissing(): boolean;

  protected get savedTo(): DirectTransfer["savedTo"] {
    return null;
  }

  protected get lacksSpace(): boolean {
    return false;
  }

  protected get shortBy(): number {
    return this.tooLarge ? this.tooLarge.needed - this.tooLarge.space : 0;
  }

  /** Bytes that this browser keeps of it. */
  protected get held(): number {
    return 0;
  }

  get snapshot(): DirectTransfer {
    return {
      id: this.id,
      direction: this.direction,
      peer: this.peer,
      label: this.label,
      files: this.files.length,
      size: this.size,
      transferred: this.transferred,
      speed: this.status === "active" ? this.speed.bytesPerSecond : 0,
      status: this.status,
      checkNumber: this.checkNumber,
      numberMissing: this.numberMissing,
      message: this.message,
      unsent: this.unsent,
      savedTo: this.savedTo,
      lacksSpace: this.lacksSpace,
      shortBy: this.shortBy,
      held: this.held,
      arrivedFrom: this.arrivedFrom,
      isForgotten: this.isForgotten,
    };
  }

  /** Call it regularly, so the speed also falls when nothing arrives. */
  measure(): void {
    if (this.status === "active") this.speed.record(this.transferred);
    else this.speed.reset();
  }

  pause(): void {
    if (this.status !== "active") return;
    this.setPaused(true);
    this.control?.send({ type: "pause" });
  }

  resume(): void {
    if (this.status !== "paused") return;
    this.setPaused(false);
    this.control?.send({ type: "resume" });
  }

  cancel(): void {
    if (this.ended) return;
    this.control?.send({ type: "cancel" });
    this.end("cancelled");
  }

  fail(error: unknown): void {
    if (this.ended) return;
    if (isError(error) && error.name === "QuotaExceededError") this.reason = "full";
    if (isStorageError(error)) this.reason = "storage";
    if (error instanceof PageFullError) this.tooLarge = error.tooLarge;
    this.control?.send(this.goodbye);
    this.end("failed", explain(error));
  }

  protected get goodbye(): Control {
    const { reason, tooLarge } = this;
    return { type: "cancel", reason, ...tooLarge };
  }

  protected abstract handle(message: Control): void;
  protected abstract lost(): void;

  protected setPaused(paused: boolean): void {
    this.paused = paused;
    this.changed();
  }

  protected setStage(stage: Stage, message: string | null = null): void {
    this.stage = stage;
    this.message = message;
    this.changed();
  }

  protected end(stage: End, message: string | null = null): void {
    this.hangUp();
    this.setStage(stage, message);
  }

  protected hangUp(): void {
    this.control?.close();
    this.control = null;
  }

  /** Answers the other device until this connection is gone or replaced. */
  protected async converse(control: ControlStream): Promise<void> {
    this.hangUp();
    this.control = control;
    try {
      while (true) {
        const message = await control.next();
        if (this.control !== control) return;
        if (!message) break;
        this.handle(message);
      }
    } catch (error) {
      if (this.control === control) this.fail(error);
      return;
    }
    this.hangUp();
    this.lost();
  }

  /** For work that runs beside the conversation: its errors end the transfer. */
  protected background(work: Promise<void>): void {
    work.catch((error) => this.fail(error));
  }
}

/** Proves knowledge of the reconnect secret, without being of use on any other connection. */
export function prove(secret: string, role: "sender" | "receiver", control: ControlStream) {
  return hashText(`${secret}:${role}:${control.link.binding}`);
}

/** What was stored can't be read when the browser deleted it, which it does on a full disk. */
const isStorageError = (error: unknown) =>
  error instanceof StorageError || (isError(error) && error.name === "NotReadableError");

function explain(error: unknown): string {
  if (!isError(error)) return "Something went wrong.";
  if (error instanceof PageFullError) return error.message;
  switch (error.name) {
    case "QuotaExceededError":
      return "This device is out of space. Free some up and send the same files again.";
    case "NotAllowedError":
      return "The browser no longer allows saving to that folder. Send the same files again to continue.";
    case "TimeoutError":
      return "Another bumblebee tab hangs while it saves files. Close it and send the same files again.";
    case "NotReadableError":
      return new StorageError().message;
    default:
      if (isBrowserError(error)) {
        return "The browser could not finish this. Send the same files again.";
      }
      return error.message || "Something went wrong.";
  }
}
