import { hashText } from "../chunk";
import { WINDOW } from "./chunk-sender";
import { Lane, type LaneSignal } from "./lane";
import type { Link } from "./link";

export type ConnectionSignal = { lane: number } & LaneSignal;

/** One WebRTC connection slows down after every lost packet. Two carry about a third more. */
const LANES = 2;
/** Devices on one network need much less than this. */
const CONNECT_TIMEOUT = 7000;
/** Time for the last messages to leave. */
const LINGER = 2000;
const MAX_MESSAGE = 64 * 1024;
/** The place of a message in the stream. */
const NUMBER_LENGTH = 4;
const DATA_HIGH = 4 * 1024 * 1024;
const DATA_LOW = 1024 * 1024;
const CONTROL_HIGH = 1024 * 1024;
const CONTROL_LOW = 256 * 1024;

const NOT_STARTED =
  "This browser could not start a direct connection. Close and open the page on this device, then send again.";
const UNREACHABLE =
  "The devices could not reach each other. Check that both are on the same Wi-Fi. Some networks, like guest Wi-Fi, stop devices from talking to each other: then use a computer running bumblebee.";

/** A link over WebRTC. The device that sends files makes the offer. */
export class Connection implements Link {
  /** Rejects with a message for people. */
  readonly opened: Promise<void>;
  binding = "";
  checkNumber = "";
  maxMessage = 0;
  onControl: Link["onControl"] = () => {};
  onData: Link["onData"] = () => {};
  onClose: Link["onClose"] = () => {};

  private readonly lanes: Lane[] = [];
  private readonly control: RTCDataChannel;
  private readonly data: RTCDataChannel[] = [];
  private readonly controlQueue: string[] = [];
  private nextToSend = 0;
  private nextToDeliver = 0;
  /** Messages that overtook others on the other lane. */
  private readonly early = new Map<number, ArrayBuffer>();
  private earlyBytes = 0;
  private closed = false;
  private wakeData = () => {};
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
      this.lanes.push(new Lane(send, address, () => this.drop()));
    }
    const [first] = this.lanes as [Lane];
    this.control = first.openChannel("control", CONTROL_LOW);
    this.control.onmessage = ({ data }) => this.onControl(String(data));
    this.control.onbufferedamountlow = () => this.sendQueuedControl();
    for (const lane of this.lanes) {
      const data = lane.openChannel("data", DATA_LOW);
      data.onmessage = (event) => this.receiveData(event.data);
      data.onbufferedamountlow = () => this.wakeData();
      this.data.push(data);
    }
    this.opened = this.open();
    this.opened.catch(() => this.drop());
  }

  async offer(): Promise<void> {
    try {
      for (const lane of this.lanes) await lane.offer();
    } catch {
      this.drop();
      throw new Error(NOT_STARTED);
    }
  }

  receive({ lane, ...signal }: ConnectionSignal): void {
    this.lanes[lane]?.receive(signal);
  }

  sendControl(text: string): void {
    if (this.closed) return;
    this.controlQueue.push(text);
    this.sendQueuedControl();
  }

  async sendData(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    if (this.closed) return;
    const channel = this.emptiest();
    if (channel.readyState !== "open") return;
    const message = new Uint8Array(NUMBER_LENGTH + bytes.length);
    new DataView(message.buffer).setUint32(0, this.nextToSend++, true);
    message.set(bytes, NUMBER_LENGTH);
    channel.send(message);
    if (this.emptiest().bufferedAmount < DATA_HIGH) return;
    await new Promise<void>((resolve) => {
      this.wakeData = resolve;
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.wakeData();
    setTimeout(() => this.drop(), LINGER);
  }

  /** Closes at once, for when the page goes away. */
  drop(): void {
    for (const { rtc } of this.lanes) rtc.close();
    this.onGone();
    this.failOpening(new Error(UNREACHABLE));
    if (this.closed) return;
    this.closed = true;
    this.wakeData();
    this.onClose();
  }

  private async open(): Promise<void> {
    const channels = this.lanes.flatMap((lane) => lane.channels);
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
    const sides = this.lanes.map((lane) => lane.fingerprints);
    this.binding = [0, 1]
      .map((side) => sides.map((lane) => lane[side]).join(" "))
      .sort()
      .join(" ");
    const digits = Number.parseInt((await hashText(this.binding)).slice(0, 12), 16) % 1_000_000;
    this.checkNumber = String(digits).padStart(6, "0");
    const limits = this.lanes.map(({ rtc }) => rtc.sctp?.maxMessageSize || MAX_MESSAGE);
    this.maxMessage = Math.min(MAX_MESSAGE, ...limits) - NUMBER_LENGTH;
  }

  private emptiest(): RTCDataChannel {
    return this.data.reduce((a, b) => (b.bufferedAmount < a.bufferedAmount ? b : a));
  }

  /** Puts the messages of all lanes back in order. */
  private receiveData(message: ArrayBuffer): void {
    if (this.closed) return;
    const number =
      message.byteLength < NUMBER_LENGTH ? -1 : new DataView(message).getUint32(0, true);
    this.earlyBytes += message.byteLength;
    if (number < this.nextToDeliver || this.early.has(number) || this.earlyBytes > WINDOW) {
      this.drop(); // only a hostile device does this
      return;
    }
    this.early.set(number, message);
    for (let next = this.early.get(this.nextToDeliver); next; ) {
      this.early.delete(this.nextToDeliver++);
      this.earlyBytes -= next.byteLength;
      this.onData(new Uint8Array(next, NUMBER_LENGTH));
      next = this.early.get(this.nextToDeliver);
    }
  }

  private sendQueuedControl(): void {
    while (this.control.readyState === "open" && this.control.bufferedAmount < CONTROL_HIGH) {
      const text = this.controlQueue.shift();
      if (text === undefined) return;
      this.control.send(text);
    }
  }
}
