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
const DATA_HIGH = 4 * 1024 * 1024;
const DATA_LOW = 1024 * 1024;
const CONTROL_HIGH = 1024 * 1024;
const CONTROL_LOW = 256 * 1024;

const UNREACHABLE =
  "The devices could not reach each other. Check that both are on the same Wi-Fi. Some networks, like guest Wi-Fi, stop devices from talking to each other: then use a computer running bumblebee.";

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
  private readonly data: RTCDataChannel[] = [];
  private readonly controlQueue: string[] = [];
  private closed = false;
  private readonly waiting = new Map<number, () => void>();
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
      const data = connection.openChannel("data", DATA_LOW);
      data.onmessage = (event) => this.onData(lane, new Uint8Array(event.data));
      data.onbufferedamountlow = () => this.waiting.get(lane)?.();
      this.data.push(data);
    }
    this.opened = this.open();
    this.opened.catch(() => this.drop());
  }

  async offer(): Promise<void> {
    for (const lane of this.connections) await lane.offer();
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
    const channel = this.data[lane];
    if (this.closed || channel?.readyState !== "open") return;
    channel.send(bytes);
    if (channel.bufferedAmount < DATA_HIGH) return;
    await new Promise<void>((resolve) => this.waiting.set(lane, resolve));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const resume of this.waiting.values()) resume();
    setTimeout(() => this.drop(), LINGER);
  }

  /** Closes at once, for when the page goes away. */
  drop(): void {
    for (const { rtc } of this.connections) rtc.close();
    this.onGone();
    this.failOpening(new Error(UNREACHABLE));
    if (this.closed) return;
    this.closed = true;
    for (const resume of this.waiting.values()) resume();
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
