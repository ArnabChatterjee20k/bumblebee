import { cleanName, isHandheld } from "../device-name";
import type { DirectTransfer } from "../direct";
import type { IntroducedPeer, IntroducerHandlers, Introducing } from "../direct/introducer";
import { randomId } from "../direct/random";
import type { HandLink } from "./hand-link";

type Hello = { type: "hello"; page: string; name: string; computer: boolean };
type Message = Hello | { type: "signal"; data: unknown };

interface Guest {
  link: HandLink;
  /** Null until it said who it is. */
  peer: IntroducedPeer | null;
  page: string | null;
}

/** More devices than anybody connects by hand. */
const MAX_GUESTS = 8;
/** A page that connected but doesn't say who it is. */
const HELLO_TIMEOUT = 10_000;

const NO_CODES = () => Promise.reject(new Error("This page has no codes to type."));

/** Does what the server does otherwise, between devices that were connected by hand. */
export class HandIntroducer implements Introducing {
  readonly online = true;
  /** Names of devices whose connection was lost since the person last connected one. */
  lost: string[] = [];
  private readonly guests = new Set<Guest>();
  /** So that a device that is connected again takes its own place. */
  private readonly page = randomId();
  /** By page, so that one that is connected again is still the chosen one. */
  private readonly ids = new Map<string, string>();

  constructor(private readonly handlers: IntroducerHandlers) {}

  get peers(): IntroducedPeer[] {
    return [...this.guests].flatMap(({ peer }) => peer ?? []);
  }

  /** Takes over a link that is open. Resolves when the other device said who it is. */
  add(link: HandLink): Promise<IntroducedPeer> {
    if (this.guests.size >= MAX_GUESTS) {
      link.close();
      return Promise.reject(new Error("Too many devices are connected. Reload the page first."));
    }
    const guest: Guest = { link, peer: null, page: null };
    this.guests.add(guest);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => link.close(), HELLO_TIMEOUT);
      link.onClose = () => {
        clearTimeout(timeout);
        this.remove(guest);
        reject(new Error("The other device left. Start again."));
      };
      link.onMessage = (text) => {
        const message = readMessage(text);
        if (!message) return link.close(); // not our page
        if (message.type === "hello") {
          clearTimeout(timeout);
          resolve(this.greeted(guest, message));
        } else if (guest.peer) this.handlers.onSignal(guest.peer.id, message.data);
      };
      this.tell(link, this.ownHello);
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
    for (const { link } of this.guests) this.tell(link, this.ownHello);
  }

  signal(to: string, data: unknown): void {
    const guest = [...this.guests].find(({ peer }) => peer?.id === to);
    if (guest) this.tell(guest.link, { type: "signal", data });
  }

  explainLoss({ direction, peer }: DirectTransfer): string {
    const { id, name } = peer;
    if (!this.peers.some((other) => other.id === id || other.name === name)) {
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

  private get ownHello(): Message {
    const { name } = this.handlers.greeting();
    return { type: "hello", page: this.page, name, computer: !isHandheld() };
  }

  private tell(link: HandLink, message: Message): void {
    link.send(JSON.stringify(message));
  }

  private greeted(guest: Guest, { page, name, computer }: Hello): IntroducedPeer {
    // Its earlier connection may not have noticed yet that it is gone.
    for (const other of [...this.guests]) {
      if (other === guest || other.page !== page) continue;
      this.guests.delete(other);
      other.link.close();
    }
    guest.page = page;
    const id = this.ids.get(page) ?? `hand-${this.ids.size + 1}`;
    this.ids.set(page, id);
    const peer = { id, name, computer, device: null, rooms: [], nearby: true, address: null };
    guest.peer = peer;
    this.lost = this.lost.filter((lost) => lost !== name);
    this.handlers.onChange();
    return peer;
  }

  private remove(guest: Guest): void {
    if (!this.guests.delete(guest)) return;
    const { peer } = guest;
    if (peer) this.lost = [...this.lost.filter((name) => name !== peer.name), peer.name];
    this.handlers.onChange();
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
  const { type, page, name, data, computer } = message;
  if (type === "signal") return { type, data };
  if (type !== "hello" || typeof page !== "string" || !/^[0-9a-f]{32}$/.test(page)) return null;
  if (typeof name !== "string") return null;
  return { type, page, name: cleanName(name) || "Device", computer: computer === true };
}
