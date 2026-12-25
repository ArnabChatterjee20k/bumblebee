import { freshConnection } from "./fresh-connection";

/** What two devices tell each other through the introducer to get connected. */
export type LaneSignal =
  { description: RTCSessionDescriptionInit } | { candidate: RTCIceCandidateInit };

/** Short drop-outs repair themselves. */
const DISCONNECT_PATIENCE = 5000;

/** One WebRTC connection of a link, with the exchange that sets it up. */
export class Lane {
  readonly rtc = freshConnection();
  readonly channels: RTCDataChannel[] = [];
  private readonly earlyCandidates: RTCIceCandidateInit[] = [];
  private applied: Promise<void> = Promise.resolve();

  constructor(
    private readonly signal: (signal: LaneSignal) => void,
    /** The other device's address as the server sees it. */
    private readonly address: string | null,
    private readonly onLost: () => void,
  ) {
    this.rtc.onicecandidate = ({ candidate }) => {
      if (candidate?.candidate) this.signal({ candidate: candidate.toJSON() });
    };
    let patience: ReturnType<typeof setTimeout> | undefined;
    this.rtc.onconnectionstatechange = () => {
      clearTimeout(patience);
      const state = this.rtc.connectionState;
      if (state === "failed" || state === "closed") this.onLost();
      if (state === "disconnected") patience = setTimeout(this.onLost, DISCONNECT_PATIENCE);
    };
  }

  /** Both sides open the same channels in the same order. */
  openChannel(label: string, lowThreshold: number): RTCDataChannel {
    const channel = this.rtc.createDataChannel(label, {
      negotiated: true,
      id: this.channels.length,
    });
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = lowThreshold;
    channel.onclose = () => this.onLost();
    this.channels.push(channel);
    return channel;
  }

  /** Starts connecting. The other side only answers. */
  async offer(): Promise<void> {
    await this.rtc.setLocalDescription();
    this.sendDescription();
  }

  /** Signals are applied one after another. Broken ones are ignored. */
  receive(signal: LaneSignal): void {
    this.applied = this.applied.then(() => this.apply(signal)).catch(() => {});
  }

  /** Of this device and the other one. */
  get fingerprints(): [string, string] {
    return [fingerprint(this.rtc.localDescription), fingerprint(this.rtc.remoteDescription)];
  }

  private async apply(signal: LaneSignal): Promise<void> {
    if ("candidate" in signal) {
      if (this.rtc.remoteDescription) await this.addCandidate(signal.candidate);
      else this.earlyCandidates.push(signal.candidate);
      return;
    }
    await this.rtc.setRemoteDescription(signal.description);
    if (signal.description.type === "offer") {
      await this.rtc.setLocalDescription();
      this.sendDescription();
    }
    for (const candidate of this.earlyCandidates.splice(0)) await this.addCandidate(candidate);
  }

  private async addCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    const copy = this.address && withAddress(candidate, this.address);
    if (copy) await this.rtc.addIceCandidate(copy);
    await this.rtc.addIceCandidate(candidate);
  }

  private sendDescription(): void {
    const { localDescription } = this.rtc;
    if (localDescription) this.signal({ description: localDescription.toJSON() });
  }
}

/** The candidate with its `.local` name, which some routers do not pass on, replaced. */
export function withAddress(
  candidate: RTCIceCandidateInit,
  address: string,
): RTCIceCandidateInit | null {
  const fields = candidate.candidate?.split(" ") ?? [];
  if (fields[2]?.toLowerCase() !== "udp" || !fields[4]?.endsWith(".local")) return null;
  fields[4] = address;
  return { ...candidate, candidate: fields.join(" ") };
}

function fingerprint(description: RTCSessionDescription | null): string {
  const found = /^a=fingerprint:(.+)$/m.exec(description?.sdp ?? "")?.[1];
  if (!found) throw new Error("The connection has no fingerprint.");
  return found.trim().toLowerCase();
}
