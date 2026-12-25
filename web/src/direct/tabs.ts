type Message = { asks: string } | { busyWith: string } | { took: string };

/** Much longer than a tab in the background needs to answer. */
const ANSWER_TIME = 500;

/** Lets the tabs of this browser find out whether one of them still works on something. */
export class Tabs {
  private readonly channel = new BroadcastChannel("bumblebee-direct");
  private readonly questions = new Map<string, () => void>();

  constructor(
    isBusyWith: (owner: string) => boolean,
    /** Another tab goes on with this transfer. */
    onTaken: (transfer: string) => void,
  ) {
    this.channel.onmessage = ({ data }: { data: Message }) => {
      if ("busyWith" in data) this.questions.get(data.busyWith)?.();
      else if ("took" in data) onTaken(data.took);
      else if (isBusyWith(data.asks)) this.send({ busyWith: data.asks });
    };
  }

  /** Whether another tab does the work of this owner. A closed one doesn't answer. */
  async isBusyWith(owner: string): Promise<boolean> {
    const answer = new Promise<boolean>((resolve) => {
      this.questions.set(owner, () => resolve(true));
      setTimeout(() => resolve(false), ANSWER_TIME);
    });
    this.send({ asks: owner });
    return answer.finally(() => this.questions.delete(owner));
  }

  tellTaken(transfer: string): void {
    this.send({ took: transfer });
  }

  close(): void {
    this.channel.close();
  }

  private send(message: Message): void {
    this.channel.postMessage(message);
  }
}
