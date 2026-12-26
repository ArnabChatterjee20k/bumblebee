import { hashText } from "../chunk";
import { cleanName, isHandheld } from "../device-name";
import type { DirectTransfer } from "../direct";
import type { IntroducedPeer, IntroducerHandlers, Introducing } from "../direct/introducer";
import { randomId } from "../direct/random";
import { isSameSecret } from "../direct/secret";
import { mark } from "../targets";
import type { HandLink } from "./hand-link";
import { secretsOfBrowser, shareSecret } from "./known-secrets";

interface Hello {
  type: "hello";
  name: string;
  computer: boolean;
  /** One for every secret this device has, with whomever. Only the first hello counts. */
  proofs: string[];
  /** It wants to hear at once whether this page is still running. */
  asks?: boolean;
  /** What tells the device that gets this apart from another one of its name here. */
  mark?: string;
  /** Its page answers when it is asked. One of an earlier version doesn't. */
  answers?: boolean;
}
type Message = Hello | { type: "ticket"; ticket: string } | { type: "signal"; data: unknown };

interface Question {
  reply: Promise<boolean>;
  heard: () => void;
}

interface Guest {
  link: HandLink;
  /** Null until it said who it is. */
  peer: IntroducedPeer | null;
  /** It was told the name of this device. */
  isTold: boolean;
  /** The mark it was told that it has here. */
  toldMark: string | undefined;
  /** The mark that this device has there. */
  ownMark: string | undefined;
  gaveTicket: boolean;
  answers: boolean;
  /** While it is asked whether it is there. */
  question: Question | null;
}

/** More devices than anybody connects by hand. */
const MAX_GUESTS = 8;
/** A page that connected but doesn't say who it is. */
const HELLO_TIMEOUT = 10_000;
/** A page that is running needs much less, unless its phone is busy. */
const ANSWER_TIME = 5000;
const MAX_TICKETS = 32;
/** Of one device, to tell others apart from it. */
const MAX_NAMES = 8;
const TICKET = /^[0-9a-f]{32}$/;
const MARK = /^#[0-9A-F]{4}$/;
const PROOF = /^[0-9a-f]{64}$/;

const NO_CODES = () => Promise.reject(new Error("This page has no codes to type."));

/** Does what the server does otherwise, between devices that were connected by hand. */
export class HandIntroducer implements Introducing {
  readonly online = true;
  /** Devices whose connection was lost and that didn't come back, with their names. */
  private readonly left = new Map<string, string>();
  /** Those of them that the person has read about. */
  private readonly read = new Set<string>();
  /** The names that each device has had, newest last. */
  private readonly names = new Map<string, string[]>();
  private readonly guests = new Set<Guest>();
  /**
   * The ids of devices, by the secret that each has. With it, one that is connected again is still
   * the chosen one. Its name proves nothing, nor does anything else that it tells others. The secret
   * is made of a ticket and the connection where that was given, so a device that passes its ticket
   * on does not share its place.
   */
  private readonly given = new Map<string, string>();
  /** For each device, those of its name that had left when it first came, and it may be. */
  private readonly couldBe = new Map<string, string[]>();
  /** The secrets that this device has with others, newest last. */
  private readonly secrets = new Set<string>();

  constructor(private readonly handlers: IntroducerHandlers) {}

  get peers(): IntroducedPeer[] {
    return [...this.guests].flatMap(({ peer }) =>
      peer ? { ...peer, mark: this.markFor(peer), couldBe: this.couldBe.get(peer.id) } : [],
    );
  }

  /** What to call the devices whose connection was lost. */
  get lost(): string[] {
    return this.namesOf([...this.left.keys()]);
  }

  /** Those of them that the person has not read about yet. */
  get newlyLost(): string[] {
    return this.namesOf([...this.left.keys()].filter((id) => !this.read.has(id)));
  }

  private namesOf(ids: string[]): string[] {
    return ids.map((id) => this.shownName({ id, name: this.left.get(id) ?? "" }));
  }

  /** Of all of them, or only these. One that is lost later, or again, is news. */
  confirmLost(ids: Iterable<string> = this.left.keys()): void {
    for (const id of ids) this.read.add(id);
    this.handlers.onChange();
  }

  hasLeft(id: string): boolean {
    return this.left.has(id);
  }

  /** Where another device has the name of this one, and what tells this one apart there. */
  get ownMarks(): { at: string; mark: string }[] {
    return [...this.guests].flatMap(({ peer, ownMark }) =>
      peer && ownMark ? { at: peer.name, mark: ownMark } : [],
    );
  }

  /** Takes over a link that is open. Resolves when the other device said who it is. */
  add(link: HandLink): Promise<IntroducedPeer> {
    if (this.guests.size >= MAX_GUESTS) {
      link.close();
      return Promise.reject(new Error("Too many devices are connected. Reload the page first."));
    }
    const guest: Guest = {
      ...{ link, peer: null, isTold: false, gaveTicket: false },
      ...{ answers: false, question: null, toldMark: undefined, ownMark: undefined },
    };
    this.guests.add(guest);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => link.close(), HELLO_TIMEOUT);
      link.onClose = () => {
        clearTimeout(timeout);
        this.remove(guest);
        reject(new Error("The other device left. Start again."));
      };
      const receive = async (text: string) => {
        const message = readMessage(text);
        if (!message) return link.close(); // not our page
        guest.question?.heard();
        if (message.type === "hello") {
          guest.answers ||= message.answers === true;
          guest.ownMark = message.mark;
          if (message.asks && guest.isTold) this.greetOne(guest);
          const peer = await this.greeted(guest, message);
          clearTimeout(timeout);
          if (peer) resolve(peer);
        } else if (message.type === "ticket") {
          this.keep(guest, await prove(message.ticket, link.binding));
        } else if (guest.peer) this.handlers.onSignal(guest.peer.id, message.data);
      };
      // One after the other, because checking who it is takes a moment.
      let last: Promise<void> = Promise.resolve();
      link.onMessage = (text) => {
        last = last.then(() => receive(text)).catch(() => link.close());
      };
      this.introduce(guest).catch(() => link.close());
    });
  }

  connect(): void {
    addEventListener("pagehide", this.leave);
  }

  /** The connections notice by themselves whether they still work. */
  hurry(): void {}

  disconnect(): void {
    removeEventListener("pagehide", this.leave);
    this.leave();
  }

  /** Only the name. Rooms are secrets between the tabs of one browser, or mean something to a server. */
  greet(): void {
    for (const guest of this.guests) if (guest.isTold) this.greetOne(guest);
  }

  signal(to: string, data: unknown): void {
    const guest = [...this.guests].find(({ peer }) => peer?.id === to);
    if (guest) this.tell(guest.link, { type: "signal", data });
  }

  isThere(id: string): Promise<boolean> {
    const guest = [...this.guests].find(({ peer }) => peer?.id === id);
    if (!guest) return Promise.resolve(false);
    if (!guest.answers) return Promise.resolve(true);
    guest.question ??= this.ask(guest);
    return guest.question.reply.finally(() => {
      guest.question = null;
    });
  }

  explainLoss({ direction, peer }: DirectTransfer): string {
    const { id } = peer;
    const name = this.shownName(peer);
    if (!this.peers.some((other) => other.id === id || other.couldBe?.includes(id))) {
      const reloaded =
        direction === "send"
          ? ""
          : ` If the page was reloaded on ${name}, the same files have to be chosen there again.`;
      return `The connection to ${name} ended. Connect the devices again and it goes on.${reloaded}`;
    }
    // It may be another tab there, which has no part in this transfer.
    return direction === "send"
      ? `Connecting to ${name} again… If this doesn’t go on in a moment, send the same files again. What has arrived is kept.`
      : `Connecting to ${name} again… If this doesn’t go on in a moment, choose the same files again there. What has arrived is kept.`;
  }

  createCode = NO_CODES;
  useCode = NO_CODES;

  /**
   * Nobody knows yet who is at the other end, so it gets a proof for every secret. Those are of no
   * use to others, nor on another connection.
   */
  private async introduce(guest: Guest): Promise<void> {
    const { binding } = guest.link;
    // Its own first: with those it keeps the place that this tab has.
    const own = [...this.secrets].reverse();
    const secrets = [...new Set([...own, ...(await secretsOfBrowser())])].slice(0, MAX_TICKETS);
    const proofs = await Promise.all(secrets.map((secret) => prove(secret, binding)));
    guest.isTold = true;
    this.greetOne(guest, { proofs });
  }

  /** The connection of a page that a phone has stopped can stay open for long. */
  private ask(guest: Guest): Question {
    const { link } = guest;
    let heard = () => {};
    const reply = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        resolve(false);
        link.close();
      }, ANSWER_TIME);
      heard = () => {
        clearTimeout(timer);
        resolve(true);
      };
    });
    this.greetOne(guest, { asks: true });
    return { reply, heard };
  }

  private hello(): Hello {
    const { name } = this.handlers.greeting();
    return { type: "hello", name, computer: !isHandheld(), proofs: [], answers: true };
  }

  private greetOne(guest: Guest, more: Partial<Hello> = {}): void {
    guest.toldMark = this.markOf(guest);
    this.tell(guest.link, { ...this.hello(), mark: guest.toldMark, ...more });
  }

  private markOf({ peer }: Guest): string | undefined {
    return peer ? this.markFor(peer) : undefined;
  }

  /** It keeps the mark when the others leave: the person may have just chosen by it. */
  private markFor({ id, name }: { id: string; name: string }): string | undefined {
    return this.called(name).some((other) => other !== id) ? mark(id) : undefined;
  }

  /** Devices that are here at the same time are not the same one. */
  private tellFromOthers(): void {
    const here = new Set(this.peers.map(({ id }) => id));
    for (const id of here) {
      const others = this.couldBe.get(id) ?? [];
      this.couldBe.set(
        id,
        others.filter((other) => !here.has(other)),
      );
    }
  }

  private called(name: string): string[] {
    return [...this.names].flatMap(([id, names]) => (names.includes(name) ? id : []));
  }

  shownName({ id, name }: { id: string; name: string }): string {
    const mark = this.markFor({ id, name });
    return mark ? `${name} ${mark}` : name;
  }

  private changed(): void {
    for (const guest of this.guests) {
      if (guest.isTold && guest.toldMark !== this.markOf(guest)) this.greetOne(guest);
    }
    this.handlers.onChange();
  }

  /** One for each connection, so that nobody can push out those of others. */
  private keep(guest: Guest, secret: string): void {
    if (guest.gaveTicket) return;
    guest.gaveTicket = true;
    this.secrets.add(secret);
    shareSecret(secret, MAX_TICKETS);
    const [oldest] = this.secrets;
    if (oldest && this.secrets.size > MAX_TICKETS) this.secrets.delete(oldest);
  }

  private tell(link: HandLink, message: Message): void {
    link.send(JSON.stringify(message));
  }

  /** An open connection keeps its id: a later hello only brings a new name. */
  private async greeted(guest: Guest, hello: Hello): Promise<IntroducedPeer | null> {
    const id = guest.peer?.id ?? (await this.idOf(guest.link, hello.proofs));
    if (!this.guests.has(guest)) return null; // it left meanwhile
    // Its earlier connection may not have noticed yet that it is gone.
    for (const other of [...this.guests]) {
      if (other === guest || other.peer?.id !== id) continue;
      this.guests.delete(other);
      other.link.close();
    }
    const { name, computer } = hello;
    if (!this.names.has(id)) this.couldBe.set(id, this.called(name));
    const before = (this.names.get(id) ?? []).filter((old) => old !== name);
    this.names.set(id, [...before, name].slice(-MAX_NAMES));
    const peer = {
      id,
      name,
      computer,
      device: null,
      rooms: [],
      nearby: true,
      address: guest.link.address,
    };
    guest.peer = peer;
    this.tellFromOthers();
    for (const back of [id, ...(this.couldBe.get(id) ?? [])]) this.left.delete(back);
    this.changed();
    return peer;
  }

  /** The id that it had, when it proves that it has the secret, or else a new one. */
  private async idOf(link: HandLink, proofs: string[]): Promise<string> {
    if (proofs.length > 0) {
      const expected: [string, string][] = [];
      for (const [secret, id] of this.given) expected.push([await prove(secret, link.binding), id]);
      // A device can have been two, in two tabs. The first proof is for the place it had last.
      for (const proof of proofs) {
        const known = expected.find(([right]) => isSameSecret(proof, right));
        if (known) return known[1];
      }
    }
    const ticket = randomId();
    const id = this.newId();
    this.given.set(await prove(ticket, link.binding), id);
    this.tell(link, { type: "ticket", ticket });
    return id;
  }

  /** With a mark that no other device has here. */
  private newId(): string {
    const taken = new Set([...this.given.values()].map(mark));
    let id = randomId();
    while (taken.has(mark(id))) id = randomId();
    return id;
  }

  private remove(guest: Guest): void {
    if (!this.guests.delete(guest)) return;
    const { peer } = guest;
    if (peer) {
      this.left.set(peer.id, peer.name);
      this.read.delete(peer.id);
    }
    this.changed();
  }

  /** So that the other device hears of it at once. */
  private readonly leave = () => {
    for (const { link } of [...this.guests]) link.close();
  };
}

function readMessage(text: string): Message | null {
  let message: Partial<Record<string, unknown>>;
  try {
    message = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof message !== "object" || message === null) return null;
  const { type, name, data, computer, ticket, proofs, asks, answers, mark } = message;
  if (type === "signal") return { type, data };
  if (type === "ticket") {
    return typeof ticket === "string" && TICKET.test(ticket) ? { type, ticket } : null;
  }
  if (type !== "hello" || typeof name !== "string") return null;
  if (!Array.isArray(proofs) || proofs.length > MAX_TICKETS) return null;
  if (!proofs.every((proof) => typeof proof === "string" && PROOF.test(proof))) return null;
  return {
    ...{ type, name: cleanName(name) || "Device", computer: computer === true, proofs },
    ...{ asks: asks === true, answers: answers === true },
    mark: typeof mark === "string" && MARK.test(mark) ? mark : undefined,
  };
}

/** Of use on one connection only. From a ticket it makes the secret, from the secret a proof. */
const prove = (secret: string, binding: string) => hashText(`${secret}:returns:${binding}`);
