import { type Control, ControlReader, encodeControl, ProtocolError } from "./messages";

/** An open connection to one device: ordered text, and lanes that each carry ordered bytes. */
export interface Link {
  /** Differs for every connection, and is the same on both sides only when nobody sits in between. */
  readonly binding: string;
  readonly checkNumber: string;
  readonly maxMessage: number;
  sendControl(text: string): void;
  /** How many lanes there are. */
  readonly lanes: number;
  /** Copies the bytes. Waits while the lane has too much on its way. */
  sendData(lane: number, bytes: Uint8Array<ArrayBuffer>): Promise<void>;
  onControl: (text: string) => void;
  onData: (lane: number, bytes: Uint8Array) => void;
  onClose: () => void;
  /** What was sent before still arrives. */
  close(): void;
}

const MAX_UNREAD = 10_000;

/** The control messages of a link, read one after another. */
export class ControlStream {
  private readonly unread: Control[] = [];
  private readonly reader = new ControlReader();
  private failure: unknown;
  private closed = false;
  private wake = () => {};

  constructor(readonly link: Link) {
    link.onControl = (text) => {
      if (this.closed) return;
      try {
        const message = this.reader.read(text);
        if (message) this.unread.push(message);
        if (this.unread.length > MAX_UNREAD) throw new ProtocolError();
      } catch (error) {
        this.failure = error;
        this.closed = true;
      }
      this.wake();
    };
    link.onClose = () => {
      this.closed = true;
      this.wake();
    };
  }

  /** Null once the connection is gone. Throws when the other device breaks the rules. */
  async next(): Promise<Control | null> {
    while (true) {
      const message = this.unread.shift();
      if (message) return message;
      if (this.failure) throw this.failure;
      if (this.closed) return null;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }

  send(message: Control): void {
    for (const text of encodeControl(message)) this.link.sendControl(text);
  }

  close(): void {
    this.closed = true;
    this.link.close();
    this.wake();
  }
}
