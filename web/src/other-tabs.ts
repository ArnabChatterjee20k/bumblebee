/** Longer than the time between two questions, also in a tab in the background. */
const ANSWER_LASTS_MS = 12_000;

export interface Sending {
  transfer: string;
  paused: boolean;
}

type Message = { question: true } | { tab: string; sending: Sending[] };

/** Tabs of one browser are one device to the computer. Here they tell each other what they send. */
export class OtherTabs {
  private readonly channel = new BroadcastChannel("bumblebee");
  private readonly tab = Math.random().toString(36);
  private readonly answers = new Map<string, { sending: Sending[]; at: number }>();

  constructor(
    private readonly ownSending: () => Sending[],
    private readonly changed: () => void,
  ) {
    this.channel.onmessage = ({ data }: MessageEvent<Message>) => {
      if ("question" in data) return this.answer(this.ownSending());
      this.answers.set(data.tab, { sending: data.sending, at: Date.now() });
      this.changed();
    };
  }

  ask(): void {
    this.channel.postMessage({ question: true } satisfies Message);
  }

  /** This tab is closing, and what it was sending stops. */
  leave(): void {
    this.answer([]);
  }

  find(transfer: string): Sending | undefined {
    for (const { sending, at } of this.answers.values()) {
      const found = sending.find((other) => other.transfer === transfer);
      if (found && Date.now() - at < ANSWER_LASTS_MS) return found;
    }
    return undefined;
  }

  private answer(sending: Sending[]): void {
    this.channel.postMessage({ tab: this.tab, sending } satisfies Message);
  }
}
