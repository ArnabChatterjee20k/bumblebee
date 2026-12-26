import type { DirectTransfer } from "./index";

export interface IntroducedPeer {
  id: string;
  name: string;
  /** Which paired device it is, on a computer that knows them. */
  device: string | null;
  rooms: string[];
  nearby: boolean;
  address: string | null;
  /** Known without a server only. */
  computer?: boolean;
  /** Tells it apart from others that have, or had, its name. Known without a server only. */
  mark?: string;
  /** Devices of its name that had left when it came. Nothing proves that it is one of them. */
  couldBe?: string[];
}

export interface IntroducerHandlers {
  /** Asked for after every new connection. */
  greeting(): { name: string; rooms: string[] };
  onChange(): void;
  onSignal(from: string, data: unknown): void;
}

type Reply = { code: string; room: string };

type ServerMessage =
  | { type: "welcome" }
  | { type: "peers"; peers: IntroducedPeer[] }
  | { type: "signal"; from: string; data: unknown }
  | { type: "code"; code: string; room: string }
  | { type: "codeAccepted"; room: string }
  | { type: "error"; message: string };

const FIRST_RETRY = 500;
const LAST_RETRY = 10_000;

/** What direct mode needs of whoever tells devices about each other. */
export type Introducing = Pick<Introducer, keyof Introducer> & {
  /** For people, about a transfer that lost its connection, when it does not come back by itself. */
  explainLoss?(transfer: DirectTransfer): string;
  /** Without a server nobody says who has left: asks the page there, and forgets it when it is silent. */
  isThere?(id: string): Promise<boolean>;
  /** With the mark, if it needs one. Also of a device that has left. */
  shownName?(peer: { id: string; name: string }): string;
};

/** The server that tells devices about each other. Keeps itself connected. */
export class Introducer {
  online = false;
  peers: IntroducedPeer[] = [];
  private socket: WebSocket | null = null;
  private retryIn = FIRST_RETRY;
  private retry: ReturnType<typeof setTimeout> | undefined;
  /** The server answers in the order it was asked. */
  private readonly questions: { resolve(reply: Reply): void; reject(error: Error): void }[] = [];

  constructor(private readonly handlers: IntroducerHandlers) {}

  connect(): void {
    // A second open connection would show up on other devices as a peer that never answers.
    this.disconnect();
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${scheme}://${location.host}/api/introduce`);
    this.socket = socket;
    socket.onopen = () => this.greet();
    socket.onmessage = ({ data }) => {
      if (this.socket === socket) this.receive(JSON.parse(data));
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.disconnected();
      this.retry = setTimeout(() => this.connect(), this.retryIn * (0.5 + Math.random() / 2));
      this.retryIn = Math.min(LAST_RETRY, this.retryIn * 2);
    };
  }

  /** The device woke up or got a network: do not wait for the next try. */
  hurry(): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.greet();
    else if (this.socket?.readyState === WebSocket.CLOSED) this.connect();
  }

  disconnect(): void {
    clearTimeout(this.retry);
    const { socket } = this;
    this.socket = null;
    socket?.close();
    this.disconnected();
  }

  greet(): void {
    this.send({ type: "hello", ...this.handlers.greeting() });
  }

  signal(to: string, data: unknown): void {
    this.send({ type: "signal", to, data });
  }

  createCode(): Promise<Reply> {
    return this.ask({ type: "createCode" });
  }

  useCode(code: string): Promise<Reply> {
    return this.ask({ type: "useCode", code });
  }

  private ask(question: object): Promise<Reply> {
    return new Promise((resolve, reject) => {
      if (!this.online) {
        reject(new Error("Not connected right now. Try again in a moment."));
        return;
      }
      this.questions.push({ resolve, reject });
      this.send(question);
    });
  }

  private send(message: object): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private receive(message: ServerMessage): void {
    switch (message.type) {
      case "welcome":
        this.online = true;
        this.retryIn = FIRST_RETRY;
        this.handlers.onChange();
        break;
      case "peers":
        this.peers = message.peers;
        this.handlers.onChange();
        break;
      case "signal":
        this.handlers.onSignal(message.from, message.data);
        break;
      case "code":
        this.questions.shift()?.resolve(message);
        break;
      case "codeAccepted":
        this.questions.shift()?.resolve({ code: "", room: message.room });
        break;
      case "error":
        this.questions.shift()?.reject(new Error(message.message));
        break;
    }
  }

  private disconnected(): void {
    this.online = false;
    this.peers = [];
    for (const { reject } of this.questions.splice(0))
      reject(new Error("The connection was lost. Try again."));
    this.handlers.onChange();
  }
}
