import type { Link } from "./link";

/** Two connected links. Whatever is sent arrives a moment later, in order per channel. */
export class FakeLink implements Link {
  readonly maxMessage = 64 * 1024;
  onControl: Link["onControl"] = () => {};
  onData: Link["onData"] = () => {};
  onClose: Link["onClose"] = () => {};
  /** Every control message sent, for looking at afterwards. */
  readonly controlSent: string[] = [];
  dataSent = 0;
  /** Data beyond this many bytes never arrives, so a test can cut a transfer that is not over. */
  stopAfter = Number.POSITIVE_INFINITY;
  /** Milliseconds the next message takes. */
  delay: () => number = () => 0;
  /** Changes data on its way. */
  tamper: (bytes: Uint8Array) => void = () => {};
  private other!: FakeLink;
  private open = true;
  /** When the last message of each channel arrives. The control channel is -1. */
  private readonly last = new Map<number, Promise<void>>();

  private constructor(readonly binding: string) {}

  static pair(binding = String(Math.random())): [FakeLink, FakeLink] {
    const pair: [FakeLink, FakeLink] = [new FakeLink(binding), new FakeLink(binding)];
    pair[0].other = pair[1];
    pair[1].other = pair[0];
    return pair;
  }

  sendControl(text: string): void {
    this.controlSent.push(text);
    this.arrive(-1).then(() => {
      if (this.open && this.other.open) this.other.onControl(text);
    });
  }

  async sendData(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    const copy = bytes.slice();
    this.tamper(copy);
    if (this.dataSent + copy.length > this.stopAfter) await new Promise(() => {});
    this.dataSent += copy.length;
    await this.arrive(0);
    if (this.open && this.other.open) this.other.onData(copy);
  }

  /** Control and data keep their own order, and overtake each other. */
  private arrive(channel: number): Promise<void> {
    const milliseconds = this.delay();
    const arrived = (this.last.get(channel) ?? Promise.resolve()).then(() => pause(milliseconds));
    this.last.set(channel, arrived);
    return arrived;
  }

  close(): void {
    // What was sent before still arrives.
    Promise.all(this.last.values()).then(() => setImmediate(() => this.cut()));
  }

  cut(): void {
    if (!this.open) return;
    this.open = false;
    this.other.open = false;
    this.onClose();
    this.other.onClose();
  }
}

export function pause(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    if (milliseconds > 0) setTimeout(resolve, milliseconds);
    else setImmediate(resolve);
  });
}

/** A folder in memory that behaves like the browser's. */
export class FakeFolder {
  /** Every change has its own time, as on a disk. */
  private static lastChange = 0;
  readonly folders = new Map<string, FakeFolder>();
  readonly files = new Map<string, Blob>();
  /** Thrown by the next writes, when set. */
  writeError: Error | null = null;
  /** Writing the file of this name never ends, as when the page is closed. */
  closeWhileWriting: string | null = null;

  constructor(private readonly top?: FakeFolder) {}

  get handle(): FileSystemDirectoryHandle {
    return this as unknown as FileSystemDirectoryHandle;
  }

  async getDirectoryHandle(name: string, { create = false } = {}): Promise<FakeFolder> {
    if (this.files.has(name)) throw new DOMException("", "TypeMismatchError");
    let folder = this.folders.get(name);
    if (!folder && create) {
      folder = new FakeFolder(this.top ?? this);
      this.folders.set(name, folder);
    }
    if (!folder) throw new DOMException("", "NotFoundError");
    return folder;
  }

  async getFileHandle(name: string, { create = false } = {}) {
    if (name.endsWith(".lnk")) throw new TypeError("Name is not allowed.");
    if (this.folders.has(name)) throw new DOMException("", "TypeMismatchError");
    if (!this.files.has(name)) {
      if (!create) throw new DOMException("", "NotFoundError");
      this.write(name, new Blob([]));
    }
    return {
      name,
      getFile: async () => this.files.get(name) as File,
      createWritable: async () => ({
        write: async (piece: Blob) => {
          const top = this.top ?? this;
          if (top.writeError) throw top.writeError;
          if (top.closeWhileWriting === name) await new Promise(() => {});
          this.write(name, this.files.get(name) as File, piece);
        },
        abort: async () => {},
        close: async () => {},
      }),
    };
  }

  private write(name: string, ...content: Blob[]): void {
    const lastModified = Math.max(Date.now(), FakeFolder.lastChange + 1);
    FakeFolder.lastChange = lastModified;
    this.files.set(name, new File(content, name, { lastModified }));
  }

  async removeEntry(name: string): Promise<void> {
    this.files.delete(name);
  }

  /** Every file as text, by path. */
  async contents(prefix = ""): Promise<Record<string, string>> {
    const found: Record<string, string> = {};
    for (const [name, content] of this.files) found[prefix + name] = await content.text();
    for (const [name, folder] of this.folders) {
      Object.assign(found, await folder.contents(`${prefix}${name}/`));
    }
    return found;
  }
}

type Listener = { onmessage?: (event: { data: string }) => void; onclose?: () => void };

/** Stands in for the server: one room called nearby, codes, and signals. */
export class FakeServer {
  /** The room of each code. */
  readonly codes = new Map<string, string>();
  readonly sockets = new Set<FakeSocket>();
  /** How many of the next signals never arrive. */
  signalsToLose = 0;
  /** True: pages look like those of the version before, which did not confirm data. */
  earlierVersion = false;
  private count = 0;

  /** Give this to `vi.stubGlobal("WebSocket", …)`. */
  get socketClass() {
    const server = this;
    return class extends FakeSocket {
      constructor() {
        super(server, `peer${++server.count}`);
      }
    };
  }

  publishPeers(): void {
    for (const socket of this.sockets) {
      const peers = [...this.sockets]
        .filter((other) => other !== socket && other.name !== "")
        .map(({ id, name, rooms }) => ({
          id,
          name,
          rooms: rooms.filter((room) => socket.rooms.includes(room)),
          device: null,
          nearby: true,
          address: null,
        }));
      socket.deliver({ type: "peers", peers });
    }
  }
}

class FakeSocket implements Listener {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState = 0;
  name = "";
  rooms: string[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;

  constructor(
    private readonly server: FakeServer,
    readonly id: string,
  ) {
    setImmediate(() => {
      if (this.readyState === FakeSocket.CLOSED) return;
      this.readyState = FakeSocket.OPEN;
      server.sockets.add(this);
      this.onopen?.();
    });
  }

  deliver(message: object): void {
    setImmediate(() => this.onmessage?.({ data: JSON.stringify(message) }));
  }

  send(text: string): void {
    const message = JSON.parse(text);
    if (message.type === "hello") {
      const known = this.name !== "";
      this.name = message.name;
      this.rooms = message.rooms;
      if (!known) this.deliver({ type: "welcome", id: this.id, address: "" });
      this.server.publishPeers();
    } else if (message.type === "createCode") {
      const code = String(482_913 + this.server.codes.size);
      const room = `the-room-of-code-${code}`;
      this.server.codes.set(code, room);
      this.deliver({ type: "code", code, room });
    } else if (message.type === "useCode") {
      const room = this.server.codes.get(message.code);
      if (room) this.deliver({ type: "codeAccepted", room });
      else this.deliver({ type: "error", code: "wrong_code", message: "Wrong code." });
    } else if (message.type === "signal") {
      if (this.server.signalsToLose > 0) {
        this.server.signalsToLose--;
        return;
      }
      const to = [...this.server.sockets].find(({ id }) => id === message.to);
      const data = { ...message.data };
      if (this.server.earlierVersion) delete data.confirms;
      to?.deliver({ type: "signal", from: this.id, data });
    }
  }

  close(): void {
    this.readyState = FakeSocket.CLOSED;
    this.server.sockets.delete(this);
    this.server.publishPeers();
    setImmediate(() => this.onclose?.());
  }
}

/** Just enough of RTCPeerConnection to run `Connection` in Node. */
export class FakePeerConnection {
  static readonly all: FakePeerConnection[] = [];
  /** False: like a network that keeps devices apart. */
  static reachable = true;
  /** As in the seconds before a browser notices that a connection is gone. */
  static losesAll = false;
  /** How many of the next connections the browser refuses to start. */
  static startsToFail = 0;
  connectionState = "new";
  localDescription: (RTCSessionDescriptionInit & { toJSON(): RTCSessionDescriptionInit }) | null =
    null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  readonly sctp = { maxMessageSize: 262_144 };
  onconnectionstatechange: () => void = () => {};
  onicecandidate: (event: { candidate: null }) => void = () => {};
  readonly channels: FakeChannel[] = [];
  private readonly number = FakePeerConnection.all.push(this);

  createDataChannel(): FakeChannel {
    const channel = new FakeChannel();
    this.channels.push(channel);
    return channel;
  }

  get signalingState(): string {
    return this.remoteDescription?.type === "offer" ? "have-remote-offer" : "stable";
  }

  createOffer = () => this.describe("offer");
  createAnswer = () => this.describe("answer");

  private async describe(type: RTCSdpType): Promise<RTCSessionDescriptionInit> {
    return { type, sdp: `v=0\r\na=fingerprint:sha-256 AB:${this.number}\r\n` };
  }

  async setLocalDescription(description?: RTCSessionDescriptionInit): Promise<void> {
    // Real ones only fail now and then without a description.
    if (!description) throw new Error("Fingerprint provided but no identity available.");
    if (FakePeerConnection.startsToFail > 0) {
      FakePeerConnection.startsToFail--;
      throw new Error("Failed to execute 'setLocalDescription'");
    }
    this.localDescription = { ...description, toJSON: () => description };
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = description;
    if (description.type !== "answer" || !FakePeerConnection.reachable) return;
    const number = Number(/AB:(\d+)/.exec(description.sdp ?? "")?.[1]);
    const other = FakePeerConnection.all[number - 1];
    for (const [i, channel] of this.channels.entries()) channel.connect(other?.channels[i]);
  }

  async addIceCandidate(): Promise<void> {}

  addEventListener(): void {}

  async getStats(): Promise<Map<string, unknown>> {
    return new Map();
  }

  close(): void {
    this.connectionState = "closed";
    for (const channel of this.channels) channel.close();
  }

  /** The network goes away: both sides notice. */
  cut(): void {
    this.close();
    for (const channel of this.channels) channel.onclose();
  }
}

export class FakeChannel {
  readyState = "connecting";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  onopen: () => void = () => {};
  onclose: () => void = () => {};
  onmessage: (event: { data: unknown }) => void = () => {};
  onbufferedamountlow: () => void = () => {};
  /** The most bytes that were on their way at once, as far as the sender can know. */
  static mostUnconfirmed = 0;
  /** Every text sent, except confirmations. */
  static controlSent: string[] = [];
  /** What a hostile page confirms instead of the truth. */
  static lie: string | null = null;
  private sent = 0;
  private confirmed = 0;
  private other: FakeChannel | undefined;

  connect(other: FakeChannel | undefined): void {
    if (!other || this.other) return;
    this.other = other;
    other.other = this;
    for (const channel of [this, other]) {
      channel.readyState = "open";
      setImmediate(() => channel.onopen());
    }
  }

  send(data: string | Uint8Array): void {
    const size = data.length;
    if (typeof data === "string" && data.startsWith("{")) FakeChannel.controlSent.push(data);
    const copy = typeof data === "string" ? data : data.slice().buffer;
    this.bufferedAmount += size;
    if (typeof data !== "string") {
      this.sent += size;
      FakeChannel.mostUnconfirmed = Math.max(
        FakeChannel.mostUnconfirmed,
        this.sent - this.confirmed,
      );
    }
    setImmediate(() => {
      this.bufferedAmount -= size;
      if (this.other?.readyState === "open" && !FakePeerConnection.losesAll) {
        if (typeof copy === "string") this.other.confirmed = Number(copy);
        const isConfirmation = typeof copy === "string" && /^\d+$/.test(copy);
        this.other.onmessage({ data: isConfirmation ? (FakeChannel.lie ?? copy) : copy });
      }
      if (this.bufferedAmount <= this.bufferedAmountLowThreshold) this.onbufferedamountlow();
    });
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    const { other } = this;
    if (other?.readyState !== "open") return;
    other.readyState = "closed";
    setImmediate(() => other.onclose());
  }
}

/** Give `{ locks: new FakeLocks() }` to `vi.stubGlobal("navigator", …)`. A new one: all pages closed. */
export class FakeLocks {
  private readonly held = new Map<string, number>();
  private last: Promise<unknown> = Promise.resolve();

  async request<T>(
    name: string,
    options: { mode?: "shared"; ifAvailable?: boolean },
    work: (lock: object | null) => Promise<T>,
  ): Promise<T> {
    if (options.ifAvailable && this.held.get(name)) return work(null);
    if (!options.ifAvailable && options.mode !== "shared") {
      const done = this.last.then(() => work({}));
      this.last = done.catch(() => {});
      return done;
    }
    const count = this.held.get(name) ?? 0;
    this.held.set(name, count + 1);
    try {
      return await work({});
    } finally {
      this.held.set(name, (this.held.get(name) ?? 1) - 1);
    }
  }
}

/** Keeps cookies like a browser, without their dates. */
export class FakeDocument extends EventTarget {
  readonly visibilityState = "visible";
  private readonly cookies = new Map<string, string>();

  get cookie(): string {
    return [...this.cookies].map((pair) => pair.join("=")).join("; ");
  }

  set cookie(text: string) {
    const [name = "", value = ""] = (text.split(";")[0] ?? "").split("=");
    this.cookies.set(name, value);
  }
}
