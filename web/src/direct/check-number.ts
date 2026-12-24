import { hashText } from "../chunk";
import type { ControlStream } from "./link";
import { type Offer, ProtocolError } from "./messages";
import { randomId } from "./random";
import { isSameSecret } from "./secret";

/**
 * Both devices show the same number when nobody sits in between. It is made of the keys of the
 * connection and of a random part from each side. The sender fixes its part before it sees the
 * other one, and tells it after. So someone in between can't try out parts until the numbers
 * match, and has one guess in a million. On later connections both sides prove a secret that was told
 * on this one, so the number still holds and nobody gets another guess.
 */
export class CheckNumber {
  private readonly own = randomId();
  /** The receiver told its part, and heard ours. */
  isTold = false;

  constructor(private readonly control: ControlStream) {}

  /** Fixes the sender's part without telling it. */
  get commitment(): Promise<string> {
    return commit(this.own, this.control);
  }

  /** Tells the sender's part, once, and gives the number. */
  finish(receiverPart: string): Promise<string> {
    if (this.isTold) throw new ProtocolError();
    this.isTold = true;
    this.control.send({ type: "random", part: this.own });
    return toNumber(this.own, receiverPart, this.control);
  }
}

/** The receiver's side. Null for a page of an earlier version: its number is easy to forge. */
export async function agreeOnNumber(control: ControlStream, offer: Offer): Promise<string | null> {
  if (!offer.commitment) return null;
  const own = randomId();
  control.send({ type: "random", part: own });
  const answer = await control.next();
  if (answer?.type !== "random") throw new ProtocolError();
  if (!isSameSecret(await commit(answer.part, control), offer.commitment))
    throw new ProtocolError();
  return toNumber(answer.part, own, control);
}

const commit = (part: string, { link }: ControlStream) => hashText(`${part}:${link.binding}`);

async function toNumber(sender: string, receiver: string, { link }: ControlStream) {
  const hash = await hashText(`${sender}:${receiver}:${link.binding}`);
  return String(Number.parseInt(hash.slice(0, 12), 16) % 1_000_000).padStart(6, "0");
}
