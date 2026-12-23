import { hashText } from "../chunk";
import { Lane, type LaneSignal } from "./lane";
import type { Link } from "./link";

export type ConnectionSignal = { lane: number } & LaneSignal;

/**
 * Lost packets slow one WebRTC connection down, or stop it for seconds. Another beside it keeps
 * the files moving.
 */
const LANES = 2;
const CONNECT_TIMEOUT = 7000;
/** Time for the last messages to leave. */
const LINGER = 2000;
const MAX_MESSAGE = 64 * 1024;
/**
 * The most bytes under way on one lane. Without a limit Chrome sends in such bursts that it drops
 * packets itself, and then hardly recovers.
 */
const IN_FLIGHT = 512 * 1024;
const ACKNOWLEDGE_EVERY = 128 * 1024;
const CONTROL_HIGH = 1024 * 1024;
const CONTROL_LOW = 256 * 1024;

const NOT_STARTED =
  "This browser could not start a direct connection. Close and open the page on this device, then send again.";
const UNREACHABLE =
  "The devices could not reach each other. Check that both are on the same Wi-Fi. Some networks, like guest Wi-Fi, stop devices from talking to each other: then use a computer running bumblebee.";

/** One stream of data. The receiver keeps answering with the number of bytes it got, as text. */
class DataLane {
  wake = () => {};
  private sent = 0;
  private confirmed = 0;
  private received = 0;
  private acknowledged = 0;

  constructor(
    private readonly channel: RTCDataChannel,
    deliver: (bytes: Uint8Array) => void,
  ) {
    channel.onmessage = ({ data }) => {
      if (typeof data === "string") {
        this.confirmed = Number(data);
        if (this.sent - this.confirmed < IN_FLIGHT) this.wake();
        return;
      }
      this.received += data.byteLength;
      if (this.received - this.acknowledged >= ACKNOWLEDGE_EVERY) {
        this.acknowledged = this.received;
        channel.send(String(this.received));
      }
      deliver(new Uint8Array(data));
    };
  }

  async send(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    if (this.channel.readyState !== "open") return;
    this.channel.send(bytes);
    this.sent += bytes.length;
    if (this.sent - this.confirmed < IN_FLIGHT) return;
    await new Promise<void>((resolve) => {
      this.wake = resolve;
    });
  }
}

/** A link over WebRTC. The device that sends files makes the offer. */
export class Connection implements Link {
  /** Rejects with a message for people. */
  readonly opened: Promise<void>;
  binding = "";
  checkNumber = "";
  maxMessage = MAX_MESSAGE;
  readonly lanes = LANES;
  onControl: Link["onControl"] = () => {};
  onData: Link["onData"] = () => {};
  onClose: Link["onClose"] = () => {};

  private readonly connections: Lane[] = [];
  private readonly control: RTCDataChannel;
  private readonly data: DataLane[] = [];
  private readonly controlQueue: string[] = [];
  private closed = false;
  private failOpening: (error: Error) => void = () => {};

  constructor(
    signal: (signal: ConnectionSignal) => void,
    /** The other device's address as the server sees it. */
    address: string | null,
    private readonly onGone: () => void,
  ) {
    if (typeof RTCPeerConnection === "undefined") {
      throw new Error(
        "This browser cannot connect to other devices directly. Use another browser, or a computer running bumblebee.",
      );
    }
    for (let lane = 0; lane < LANES; lane++) {
      const send = (message: LaneSignal) => signal({ lane, ...message });
      this.connections.push(new Lane(send, address, () => this.drop()));
    }
    const [first] = this.connections as [Lane];
    this.control = first.openChannel("control", CONTROL_LOW);
    this.control.onmessage = ({ data }) => this.onControl(String(data));
    this.control.onbufferedamountlow = () => this.sendQueuedControl();
    for (const [lane, connection] of this.connections.entries()) {
      const deliver = (bytes: Uint8Array) => this.onData(lane, bytes);
      this.data.push(new DataLane(connection.openChannel("data", 0), deliver));
    }
    this.opened = this.open();
    this.opened.catch(() => this.drop());
  }

  async offer(): Promise<void> {
    try {
      for (const lane of this.connections) await lane.offer();
    } catch {
      this.drop();
      throw new Error(NOT_STARTED);
    }
  }

  receive({ lane, ...signal }: ConnectionSignal): void {
    this.connections[lane]?.receive(signal);
  }

  sendControl(text: string): void {
    if (this.closed) return;
    this.controlQueue.push(text);
    this.sendQueuedControl();
  }

  async sendData(lane: number, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    if (!this.closed) await this.data[lane]?.send(bytes);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const lane of this.data) lane.wake();
    setTimeout(() => this.drop(), LINGER);
  }

  /** Closes at once, for when the page goes away. */
  drop(): void {
    for (const { rtc } of this.connections) rtc.close();
    this.onGone();
    this.failOpening(new Error(UNREACHABLE));
    if (this.closed) return;
    this.closed = true;
    for (const lane of this.data) lane.wake();
    this.onClose();
  }

  private async open(): Promise<void> {
    const channels = this.connections.flatMap((lane) => lane.channels);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(UNREACHABLE)), CONNECT_TIMEOUT);
      this.failOpening = (error) => {
        clearTimeout(timeout);
        reject(error);
      };
      for (const channel of channels) {
        channel.onopen = () => {
          if (channels.some(({ readyState }) => readyState !== "open")) return;
          clearTimeout(timeout);
          resolve();
        };
      }
    });
    const sides = this.connections.map((lane) => lane.fingerprints);
    this.binding = [0, 1]
      .map((side) => sides.map((lane) => lane[side]).join(" "))
      .sort()
      .join(" ");
    const digits = Number.parseInt((await hashText(this.binding)).slice(0, 12), 16) % 1_000_000;
    this.checkNumber = String(digits).padStart(6, "0");
    if (this.closed) throw new Error(UNREACHABLE);
    const limits = this.connections.map(({ rtc }) => rtc.sctp?.maxMessageSize || MAX_MESSAGE);
    this.maxMessage = Math.min(MAX_MESSAGE, ...limits);
  }

  private sendQueuedControl(): void {
    while (this.control.readyState === "open" && this.control.bufferedAmount < CONTROL_HIGH) {
      const text = this.controlQueue.shift();
      if (text === undefined) return;
      this.control.send(text);
    }
  }
}
