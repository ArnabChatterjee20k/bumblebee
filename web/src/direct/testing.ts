import type { Link } from "./link";

/** Two connected links. Whatever is sent arrives a moment later, in order per channel. */
export class FakeLink implements Link {
  readonly checkNumber = "123456";
  readonly maxMessage = 64 * 1024;
  onControl: Link["onControl"] = () => {};
  onData: Link["onData"] = () => {};
  onClose: Link["onClose"] = () => {};
  /** Every control message sent, for looking at afterwards. */
  readonly controlSent: string[] = [];
  dataSent = 0;
  /** Changes data on its way. */
  tamper: (bytes: Uint8Array) => void = () => {};
  private other!: FakeLink;
  private open = true;

  private constructor(readonly binding: string) {}

  static pair(binding = String(Math.random())): [FakeLink, FakeLink] {
    const pair: [FakeLink, FakeLink] = [new FakeLink(binding), new FakeLink(binding)];
    pair[0].other = pair[1];
    pair[1].other = pair[0];
    return pair;
  }

  sendControl(text: string): void {
    this.controlSent.push(text);
    setImmediate(() => {
      if (this.open && this.other.open) this.other.onControl(text);
    });
  }

  async sendData(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    const copy = bytes.slice();
    this.tamper(copy);
    await new Promise(setImmediate);
    if (!this.open || !this.other.open) return;
    this.dataSent += copy.length;
    this.other.onData(copy);
  }

  close(): void {
    // Later than what was sent just before.
    setImmediate(() => setImmediate(() => this.cut()));
  }

  cut(): void {
    if (!this.open) return;
    this.open = false;
    this.other.open = false;
    this.onClose();
    this.other.onClose();
  }
}

/** A folder in memory that behaves like the browser's. */
export class FakeFolder {
  readonly folders = new Map<string, FakeFolder>();
  readonly files = new Map<string, Blob>();
  /** Thrown by the next writes, when set. */
  writeError: Error | null = null;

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
      this.files.set(name, new Blob([]));
    }
    return {
      name,
      createWritable: async () => ({
        write: async (content: Blob) => {
          const error = this.writeError ?? this.top?.writeError;
          if (error) throw error;
          this.files.set(name, content);
        },
        close: async () => {},
      }),
    };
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
  readonly sockets = new Set<FakeSocket>();
  /** How many of the next signals never arrive. */
  signalsToLose = 0;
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
      this.deliver({ type: "code", code: "482913", room: "a-room-from-a-code" });
    } else if (message.type === "useCode") {
      const right = message.code === "482913";
      if (right) this.deliver({ type: "codeAccepted", room: "a-room-from-a-code" });
      else this.deliver({ type: "error", code: "wrong_code", message: "Wrong code." });
    } else if (message.type === "signal") {
      if (this.server.signalsToLose > 0) {
        this.server.signalsToLose--;
        return;
      }
      const to = [...this.server.sockets].find(({ id }) => id === message.to);
      to?.deliver({ type: "signal", from: this.id, data: message.data });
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

  async setLocalDescription(): Promise<void> {
    const type = this.remoteDescription ? "answer" : "offer";
    const sdp = `v=0\r\na=fingerprint:sha-256 AB:${this.number}\r\n`;
    this.localDescription = { type, sdp, toJSON: () => ({ type, sdp }) };
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = description;
    if (description.type !== "answer" || !FakePeerConnection.reachable) return;
    const number = Number(/AB:(\d+)/.exec(description.sdp ?? "")?.[1]);
    const other = FakePeerConnection.all[number - 1];
    for (const [i, channel] of this.channels.entries()) channel.connect(other?.channels[i]);
  }

  async addIceCandidate(): Promise<void> {}

  close(): void {
    for (const channel of this.channels) channel.close();
  }

  /** The network goes away: both sides notice. */
  cut(): void {
    this.close();
    for (const channel of this.channels) channel.onclose();
  }
}

class FakeChannel {
  readyState = "connecting";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  onopen: () => void = () => {};
  onclose: () => void = () => {};
  onmessage: (event: { data: unknown }) => void = () => {};
  onbufferedamountlow: () => void = () => {};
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
    const copy = typeof data === "string" ? data : data.slice().buffer;
    this.bufferedAmount += size;
    setImmediate(() => {
      this.bufferedAmount -= size;
      if (this.other?.readyState === "open") this.other.onmessage({ data: copy });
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
