import { logTry } from "../direct/connection-log";
import { describeSelf, freshConnection } from "../direct/fresh-connection";
import { NO_ADDRESS, UNREACHABLE, withOwnAddress } from "../direct/own-address";
import { randomId } from "../direct/random";
import {
  type Code,
  CodeError,
  type CodeKind,
  ID_BYTES,
  isHidden,
  isUsable,
  readCode,
  writeCode,
} from "./codes";
import { candidatesIn, fromSdp, toSdp } from "./sdp";

/** Some browsers never say that they are done looking for their own addresses. */
const GATHER_AT_MOST = 5000;
/** After the first address, others follow quickly. */
const GATHER_QUIET = 700;
/** Once both codes are exchanged. The other browser may notice a little later. */
const CONNECT_TIMEOUT = 20_000;
/** As the server allows. */
const MAX_MESSAGE = 64 * 1024;

/**
 * The first connection between two devices, made with one code each. It only carries the messages
 * that a server would pass on otherwise, never files.
 */
export class HandLink {
  onMessage: (text: string) => void = () => {};
  /** Only called when it was open. */
  onClose: () => void = () => {};
  /** The other device has read the code of this one, and tries to get here. */
  onReached: () => void = () => {};
  /** Resolves when messages can be sent. */
  readonly opened: Promise<void>;

  /** Of the other device, when its code or the connection tells it. */
  address: string | null = null;

  private readonly fingerprints = { offer: "", answer: "" };
  private readonly rtc = freshConnection();
  private readonly channel = this.rtc.createDataChannel("introduce", { negotiated: true, id: 0 });
  private readonly note = logTry("With codes", this.rtc);
  private isOpen = false;
  private isClosed = false;
  private failOpening: (error: Error) => void = () => {};

  private constructor(
    private readonly id: string,
    /** The browser knows more addresses than it tells. */
    private readonly isHiding: boolean,
  ) {
    this.opened = new Promise((resolve, reject) => {
      this.failOpening = reject;
      this.channel.onopen = () => {
        this.isOpen = true;
        this.address = this.addressInUse() ?? this.address;
        resolve();
      };
    });
    this.opened.catch(() => {}); // whoever waits hears of it
    this.channel.onmessage = ({ data }) => {
      if (typeof data === "string" && data.length <= MAX_MESSAGE) this.onMessage(data);
      else this.close();
    };
    this.channel.onclose = () => this.close();
    this.rtc.onconnectionstatechange = () => {
      const { connectionState } = this.rtc;
      if (connectionState === "connecting") this.onReached();
      // Before it was open this says nothing: the other device may still have to read a code.
      if (this.isOpen && (connectionState === "failed" || connectionState === "closed")) {
        this.close();
      }
    };
  }

  /**
   * The first device: shows this code, and waits for `finish`. `onAsk` is called when the browser is
   * about to ask for the camera.
   */
  static offer(onAsk?: () => void): Promise<{ link: HandLink; code: string }> {
    const id = randomId().slice(0, 2 * ID_BYTES);
    return withOwnAddress((isHidden) => HandLink.make(id, isHidden), onAsk);
  }

  /** The second device: reads the code of the first one, and shows one of its own. */
  static async answer(text: string, onAsk?: () => void): Promise<{ link: HandLink; code: string }> {
    const offer = readCode(text);
    if (offer.kind !== "offer") throw new CodeError(WRONG_CODE);
    const make = (isHidden: boolean) => HandLink.make(offer.id, isHidden, offer);
    // One of the two has to tell its address. If the first did, this one need not ask.
    if (openAddress(offer)) return make(true);
    return withOwnAddress(make, onAsk);
  }

  /** Browsers sometimes fail to start a connection, and then a new one works. */
  private static async make(id: string, isHidden: boolean, offer?: Code) {
    const start = async () => {
      const link = new HandLink(id, isHidden);
      try {
        if (offer) await link.take(offer);
        return { link, code: await link.describe(offer ? "answer" : "offer") };
      } catch (error) {
        link.close();
        throw error;
      }
    };
    return start().catch((error) => {
      if (error instanceof CodeError) throw error;
      return start();
    });
  }

  /** Whether this code answers the one that was made here. */
  expects(text: string): boolean {
    try {
      const { kind, id } = readCode(text);
      return kind === "answer" && id === this.id;
    } catch {
      return false;
    }
  }

  /** The first device read the answer. Throws for a wrong code, and then takes another. */
  async finish(text: string): Promise<void> {
    const answer = readCode(text);
    if (answer.kind !== "answer") throw new CodeError(OWN_CODE);
    if (answer.id !== this.id) throw new CodeError(OLD_CODE);
    await this.take(answer);
    const timeout = setTimeout(() => this.close(), CONNECT_TIMEOUT);
    await this.opened.finally(() => clearTimeout(timeout));
  }

  /** Text that both sides know, and that no other connection has. */
  get binding(): string {
    return `${this.fingerprints.offer}:${this.fingerprints.answer}`;
  }

  send(text: string): void {
    if (this.channel.readyState === "open" && text.length <= MAX_MESSAGE) this.channel.send(text);
  }

  /** For people, when no connection comes about. */
  get whyUnreachable(): string {
    return this.isHiding && !this.address ? NO_ADDRESS : UNREACHABLE;
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    if (!this.isOpen) this.note("gave up");
    this.rtc.close();
    this.failOpening(new Error(this.whyUnreachable));
    if (this.isOpen) this.onClose();
  }

  private readonly sayPlainly = (error: Error): never => {
    this.note(error.name); // its text could hold an address
    throw new Error(NOT_STARTED);
  };

  private async take(code: Code): Promise<void> {
    await this.rtc
      .setRemoteDescription({ type: code.kind, sdp: toSdp(code) })
      .catch(this.sayPlainly);
    this.fingerprints[code.kind] = code.fingerprint.join();
    this.address = openAddress(code);
    this.note("read the code of the other device");
  }

  /** Not every browser can say. */
  private addressInUse(): string | null {
    const pair = this.rtc.sctp?.transport.iceTransport.getSelectedCandidatePair?.();
    const address = pair?.remote?.address ?? "";
    return isUsable(address) && !isHidden(address) ? address : null;
  }

  private async describe(kind: CodeKind): Promise<string> {
    await describeSelf(this.rtc).catch(this.sayPlainly);
    await this.gathered();
    const described = fromSdp(this.rtc.localDescription?.sdp ?? "");
    if (described.candidates.length === 0) {
      // It can still work when the other device tells its address, because one is enough.
      if (!this.isHiding || (kind === "answer" && !this.address)) {
        throw new CodeError(this.isHiding ? NO_ADDRESS : NO_NETWORK);
      }
    }
    this.fingerprints[kind] = described.fingerprint.join();
    this.note("made its code");
    return writeCode({ kind, id: this.id, ...described });
  }

  private gathered(): Promise<void> {
    const { rtc } = this;
    return new Promise((resolve) => {
      let quiet: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        clearTimeout(quiet);
        clearTimeout(limit);
        rtc.removeEventListener("icecandidate", look);
        resolve();
      };
      const look = () => {
        if (rtc.iceGatheringState === "complete") return finish();
        if (candidatesIn(rtc.localDescription?.sdp ?? "").length === 0) return;
        clearTimeout(quiet);
        quiet = setTimeout(finish, GATHER_QUIET);
      };
      const limit = setTimeout(finish, GATHER_AT_MOST);
      rtc.addEventListener("icecandidate", look);
      look();
    });
  }
}

const openAddress = ({ candidates }: Code) =>
  candidates.find(({ address }) => !isHidden(address))?.address ?? null;

/** What the browser says is for programmers. */
const NOT_STARTED =
  "The browser could not start the connection. Start again. If that doesn’t help, reload the page on both devices.";

const NO_NETWORK =
  "This device is not on a network. Connect it to Wi-Fi or turn on its hotspot, then try again.";
const WRONG_CODE =
  "This is the second code. The device that shows the first code has to scan it, not this one.";
const OWN_CODE =
  "This is the first code. Scan the one that the other device shows after it has read the first.";
const OLD_CODE =
  "This code belongs to an earlier try. Scan the code that the other device shows now, or start again on both.";
