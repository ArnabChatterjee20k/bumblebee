import { randomId } from "../direct/random";
import { type Code, CodeError, type CodeKind, ID_BYTES, readCode, writeCode } from "./codes";
import { candidatesIn, fromSdp, toSdp } from "./sdp";

/** Some browsers never say that they are done looking for their own addresses. */
const GATHER_AT_MOST = 5000;
/** After the first address, others follow quickly. */
const GATHER_QUIET = 700;
/** Once both codes are exchanged. The other browser may notice a little later. */
const CONNECT_TIMEOUT = 20_000;
/** As the server allows. */
const MAX_MESSAGE = 64 * 1024;

export const UNREACHABLE =
  "The devices could not reach each other. Check that both are on the same Wi-Fi and that both pages are still open, then start again. Some networks, like guest Wi-Fi, stop devices from talking to each other.";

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

  private readonly fingerprints = { offer: "", answer: "" };
  private readonly rtc = new RTCPeerConnection();
  private readonly channel = this.rtc.createDataChannel("introduce", { negotiated: true, id: 0 });
  private isOpen = false;
  private isClosed = false;
  private failOpening: (error: Error) => void = () => {};

  private constructor(private readonly id: string) {
    this.opened = new Promise((resolve, reject) => {
      this.failOpening = reject;
      this.channel.onopen = () => {
        this.isOpen = true;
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

  /** The first device: shows this code, and waits for `finish`. */
  static async offer(): Promise<{ link: HandLink; code: string }> {
    const link = new HandLink(randomId().slice(0, 2 * ID_BYTES));
    return { link, code: await link.describe("offer") };
  }

  /** The second device: reads the code of the first one, and shows one of its own. */
  static async answer(text: string): Promise<{ link: HandLink; code: string }> {
    const offer = readCode(text);
    if (offer.kind !== "offer") throw new CodeError(WRONG_CODE);
    const link = new HandLink(offer.id);
    await link.take(offer);
    return { link, code: await link.describe("answer") };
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

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.rtc.close();
    this.failOpening(new Error(UNREACHABLE));
    if (this.isOpen) this.onClose();
  }

  private async take(code: Code): Promise<void> {
    await this.rtc.setRemoteDescription({ type: code.kind, sdp: toSdp(code) });
    this.fingerprints[code.kind] = code.fingerprint.join();
  }

  private async describe(kind: CodeKind): Promise<string> {
    await this.rtc.setLocalDescription();
    await this.gathered();
    const described = fromSdp(this.rtc.localDescription?.sdp ?? "");
    if (described.candidates.length === 0) {
      this.close();
      throw new CodeError(
        "This device is not on a network that others can reach. Connect it to your Wi-Fi, then try again.",
      );
    }
    this.fingerprints[kind] = described.fingerprint.join();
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

const WRONG_CODE =
  "This is the second code. The device that shows the first code has to scan it, not this one.";
const OWN_CODE =
  "This is the first code. Scan the one that the other device shows after it has read the first.";
const OLD_CODE =
  "This code belongs to an earlier try. Scan the code that the other device shows now, or start again on both.";
