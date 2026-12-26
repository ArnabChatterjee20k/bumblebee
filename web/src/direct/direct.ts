import { fileListHash } from "../chunk";
import { detailsOf } from "../file-details";
import { Observable } from "../observable";
import { agreeOnNumber } from "./check-number";
import { ChosenDevice } from "./chosen-device";
import { Connection, type ConnectionSignal } from "./connection";
import type { Direct, DirectState, OutgoingFile, PairingCode } from "./index";
import {
  type IntroducedPeer,
  Introducer,
  type IntroducerHandlers,
  type Introducing,
} from "./introducer";
import { type Kept, KeptMark, lostText } from "./kept";
import { ControlStream } from "./link";
import {
  insistPossibleSize,
  MAX_FILES,
  type Offer,
  OfferError,
  type ReconnectKey,
} from "./messages";
import {
  type CameraQuestion,
  isAddressHidden,
  NO_ADDRESS,
  SilentError,
  slowText,
} from "./own-address";
import { PinGuard } from "./pin-guard";
import { randomId } from "./random";
import { type Download, Receiving } from "./receiving";
import { download } from "./save";
import { isSameSecret } from "./secret";
import { Sending } from "./sending";
import { prove } from "./session";
import { StorageError, Store, type StoredFiles } from "./store";
import { Tabs } from "./tabs";
import { FORGET_AFTER, REFUSE_AFTER, type Try, TryGuard } from "./try-guard";
import { WakeLock } from "./wake-lock";
import { within } from "./within";

/** What devices send each other through the introducer. */
type Signal =
  | ({ connection: string } & ConnectionSignal)
  /** "Did we lose each other?" The tag is only known to the two devices of a transfer. */
  | { looking: string }
  | { here: string };

/** A transfer that both devices have the key of. */
interface Known {
  id: string;
  key: ReconnectKey;
  /** From the connection on which the key was told. */
  checkNumber: string | null;
}

const VANISHING =
  "Several offers ended before you could answer. The connection may be bad, or someone may be trying to get between your devices. Compare the check number before you accept.";
const TOO_MANY =
  "This page takes no new files directly for up to 10 minutes, because too many offers are waiting or disappeared unanswered. Decline those you don’t expect. Sending through a computer still works.";
const UNREADABLE =
  "This browser can’t read what this page has stored here, perhaps because the disk is full. Free some space. Until then, no files can be sent directly to this device.";
const REDRAW_EVERY = 250;
const LOOK_EVERY = 3000;
/** Time for a device to say that it knows a key. */
const ANSWER_TIME = 1000;
const CONNECT_TRIES = 3;
const RETRY_AFTER = 300;
/** So soon after its first answer a device is asked again while it is connected to. */
const ASK_AGAIN_AFTER = 1000;
/** A page that has nothing else to do answers much sooner. */
const SLOW_ANSWER = 1500;
const READ_AGAIN_AFTER = 3000;
const DISTRUST_FOR = 60_000;
const OTHERS_FIRST = 1000;
const OFFER_TIMEOUT = 20_000;
const PIN_TIMEOUT = 5 * 60_000;
/** One less than the server allows, because every browser has a room of its own. */
const MAX_ROOMS = 31;
/** Connections and unanswered offers one device may have open here. */
const MAX_PER_PEER = 20;

/** What others know this browser by. When it can't be kept, it is another one after a reload. */
interface OwnId {
  id: string;
  isKept: boolean;
}

/** Makes whoever tells this device about others. */
export type Introduce = (handlers: IntroducerHandlers) => Introducing;

const isSame = (sending: Sending, transfer: string, peer: IntroducedPeer): boolean =>
  sending.transfer === transfer && sending.peer.id === peer.id;

export class DirectMode extends Observable implements Direct {
  private readonly introducer: Introducing;
  private readonly connections = new Map<string, { peer: string; connection: Connection }>();
  /** Cancelled and no longer in the list, but the other device doesn't know yet. */
  private removed: Sending[] = [];
  /** By the device that each is going to. */
  private readonly opening = new Map<Connection, string>();
  /** Those who wait to hear that a device knows a key. */
  private readonly asked = new Set<(tag: string, from: string) => void>();
  private tabs: Tabs | null = null;
  /** For every transfer that is being connected. */
  private readonly chosen = new Set<ChosenDevice>();
  /** Incoming connections that have not become a transfer yet, by peer. */
  private readonly arriving = new Map<string, number>();
  /** While offers of a transfer wait for an earlier try to stop: the last one that came. */
  private readonly newestOffers = new Map<string, ControlStream>();
  /** Newest first, as shown. */
  private transfers: (Sending | Receiving)[] = [];
  private readonly seeking = new Set<Sending>();
  /** Devices that lately said they were the receiver, but did not connect or prove it. */
  private readonly unproven = new Set<string>();
  private readonly pinGuard = new PinGuard();
  private readonly tryGuard = new TryGuard();
  private readonly wakeLock = new WakeLock();
  private readonly keptMark: KeptMark;
  private lost: Kept = { pin: false, paired: false };
  private isUnreadable = false;
  private refusedFrom: string | null = null;
  private refusedAt = Number.NEGATIVE_INFINITY;
  private stored: StoredFiles[] = [];
  private readAgain: ReturnType<typeof setTimeout> | undefined;
  private rooms: string[] = [];
  /** Only tabs of this browser know it, so whoever is in it is this device. */
  private ownRoom = randomId();
  private redraw: ReturnType<typeof setInterval> | undefined;
  private look: ReturnType<typeof setInterval> | undefined;
  private device: Promise<OwnId> | null = null;
  /** For a browser that has no id yet. */
  private readonly newDevice = randomId();

  constructor(
    private name: string,
    private readonly store = new Store(),
    private readonly downloadFile: Download = download,
    introduce: Introduce = (handlers) => new Introducer(handlers),
  ) {
    super();
    this.introducer = introduce({
      greeting: () => ({ name: this.name, rooms: [this.ownRoom, ...this.rooms] }),
      onChange: () => this.peersChanged(),
      onSignal: (from, data) => this.receiveSignal(from, data as Signal),
    });
    this.keptMark = new KeptMark(`${store.name}.kept`);
    store.onClosed = () => this.readStored().catch(() => {});
    store.onFree = () => this.judgeSpace();
  }

  get state(): DirectState {
    return {
      online: this.introducer.online,
      peers: this.introducer.peers.map(
        ({ id, name, device, nearby, rooms, computer, mark, couldBe }) => ({
          id,
          name,
          device,
          computer,
          mark,
          couldBe,
          nearby,
          paired: rooms.some((room) => this.rooms.includes(room)),
        }),
      ),
      transfers: this.transfers.map(({ snapshot }) => {
        const { status, message, peer } = snapshot;
        const explainLoss = status === "reconnecting" && this.introducer.explainLoss?.(snapshot);
        return {
          ...snapshot,
          message: explainLoss || message,
          peer: { ...peer, name: this.shownName(peer) },
        };
      }),
      warning: this.warning,
      stored: this.stored.filter(({ id }) => !this.transfer(id)),
      refusedFrom: this.refusedFrom,
      deletedSpace: this.store.spaceToCome.state,
      lost: lostText(this.lost),
    };
  }

  start(): void {
    if (this.look !== undefined) return;
    this.look = setInterval(() => this.lookForLost(), LOOK_EVERY);
    this.tabs = new Tabs(
      (owner) =>
        this.transfers.some((t) => t instanceof Receiving && t.owner === owner && !t.ended),
      (id) => this.receiving(id)?.leaveToOtherTab(),
    );
    addEventListener("online", this.onWake);
    addEventListener("pagehide", this.onPageHide);
    document.addEventListener("visibilitychange", this.onWake);
    this.store
      .cleanUp()
      .catch(() => {}) // on a full disk nothing can be written, but still be read
      .then(() => this.readStored())
      .catch(() => {}) // without storage, devices nearby still work
      .finally(() => {
        if (this.look !== undefined) this.introducer.connect();
      });
  }

  stop(): void {
    clearInterval(this.look);
    clearTimeout(this.readAgain);
    this.look = undefined;
    this.tabs?.close();
    removeEventListener("online", this.onWake);
    removeEventListener("pagehide", this.onPageHide);
    document.removeEventListener("visibilitychange", this.onWake);
    this.introducer.disconnect();
    this.dropConnections();
  }

  setName(name: string): void {
    this.name = name;
    this.introducer.greet();
  }

  async setReceivePin(pin: string | null): Promise<void> {
    await saved(this.store.setSetting("pin", pin));
    this.keptMark.set({ pin: pin !== null });
    await this.lookForLoss();
  }

  confirmRefused(): void {
    this.refusedFrom = null;
    this.changed();
  }

  confirmLost(): void {
    const kept = this.keptMark.get();
    this.keptMark.set({
      pin: kept.pin && !this.lost.pin,
      paired: kept.paired && !this.lost.paired,
    });
    this.lost = { pin: false, paired: false };
    this.changed();
  }

  getReceivePin(): Promise<string | null> {
    return this.store.setting("pin");
  }

  async createCode(): Promise<PairingCode> {
    const { code, room } = await this.introducer.createCode();
    await this.useLink(room);
    // Every code has a room of its own, so whoever else is in there used it.
    const usedBy = () => {
      const guests = this.introducer.peers.filter(
        ({ rooms }) => rooms.includes(room) && !rooms.includes(this.ownRoom),
      );
      return this.state.peers.filter(({ id }) => guests.some((guest) => guest.id === id));
    };
    return { code, link: `${location.origin}/#pair=${room}`, usedBy };
  }

  async useCode(code: string): Promise<void> {
    const { room } = await this.introducer.useCode(code.replace(/\s/g, ""));
    await this.useLink(room);
  }

  async useLink(room: string): Promise<void> {
    if (!/^[\w-]{16,128}$/.test(room)) throw new Error("This link does not work. Make a new one.");
    if (!this.rooms.includes(room)) {
      await saved(this.store.putRoom({ room, created: Date.now(), used: false }));
      await this.loadRooms();
    }
    this.introducer.greet();
  }

  async unpair(peerId: string): Promise<void> {
    const shared = this.peer(peerId)?.rooms ?? [];
    await saved(this.store.deleteRooms(shared));
    if (!(await this.isPaired())) this.keptMark.set({ paired: false });
    await this.loadRooms();
    this.introducer.greet();
  }

  async send(peerId: string, files: OutgoingFile[]): Promise<void> {
    const peer = this.peer(peerId);
    if (!peer) throw new Error("That device is not connected any more.");
    if (files.length === 0) throw new Error("There are no files to send.");
    if (files.length > MAX_FILES) {
      throw new Error(
        `Send at most ${MAX_FILES.toLocaleString()} files at once. A zip of them works too.`,
      );
    }
    const metas = files.map(detailsOf);
    insistPossibleSize(metas);
    // Before waiting for anything: it may leave meanwhile, and another one must not pass for it.
    const chosen = this.choose(peer);
    try {
      const transfer = await fileListHash(metas);
      const own = await this.ownId();
      // Nothing to wait for from here on, or two sends of the same files would not see each other.
      this.replaceEarlier((earlier) => isSame(earlier, transfer, peer));
      const sending = new Sending(
        randomId(),
        { id: peer.id, name: peer.name },
        files,
        transfer,
        own.id,
        this.store,
        () => this.transferChanged(),
      );
      if (!own.isKept) sending.isForgotten = true;
      this.show(sending);
      this.startSending(sending, peer, chosen);
    } catch (error) {
      this.chosen.delete(chosen);
      throw error;
    }
  }

  async accept(id: string, folder?: FileSystemDirectoryHandle): Promise<void> {
    const receiving = this.receiving(id);
    await receiving?.accept(folder);
    this.tabs?.tellTaken(id);
    if (receiving?.accepted) this.endEarlierTries(receiving);
  }

  private endEarlierTries(receiving: Receiving): void {
    const newestFirst = this.transfers.filter((t) => t instanceof Receiving);
    const place = newestFirst.indexOf(receiving);
    if (place < 0) return; // the person has removed it
    for (const old of newestFirst.slice(place + 1)) {
      // A reloaded page comes back under a new id. With the old one still here, it is another device.
      const isAnother = old.peer.id !== receiving.peer.id && this.peer(old.peer.id);
      if (!isAnother) old.giveWayTo(receiving);
    }
  }

  decline(id: string): void {
    const receiving = this.receiving(id);
    receiving?.decline();
    // Without pieces there are at most notes about files in a folder, and they take no space.
    if (receiving?.status === "declined" && receiving.snapshot.transferred > 0) {
      this.freeSpaceOf(receiving);
    }
  }

  filesOf(id: string): OutgoingFile[] {
    const transfer = this.transfer(id);
    return transfer instanceof Sending ? transfer.outgoing : [];
  }

  submitPin(id: string, pin: string): void {
    const transfer = this.transfer(id);
    if (transfer instanceof Sending) transfer.submitPin(pin);
  }

  pause(id: string): void {
    this.transfer(id)?.pause();
  }

  resume(id: string): void {
    this.transfer(id)?.resume();
  }

  cancel(id: string): void {
    const transfer = this.transfer(id);
    transfer?.cancel();
    if (transfer instanceof Receiving && transfer.status === "cancelled") {
      this.freeSpaceOf(transfer);
    }
  }

  /** The person doesn't want it, so nothing of it is needed any more. */
  private freeSpaceOf(receiving: Receiving): void {
    receiving
      .free((owner) => this.isBusyElsewhere(owner))
      .then(() => this.unlist(receiving.id))
      .catch(() => {}); // then the card still says what it takes
  }

  /** For a finished one that went to the browser's downloads. */
  downloadAgain(id: string): void {
    const transfer = this.transfer(id);
    if (transfer instanceof Receiving) transfer.downloadAgain();
  }

  async dismiss(id: string): Promise<void> {
    const transfer = this.transfer(id);
    if (!transfer) return;
    this.hide(transfer);
    if (transfer instanceof Receiving) {
      await transfer.dismiss((owner) => this.isBusyElsewhere(owner));
      this.unlist(id);
    } else {
      transfer.cancel();
      if (transfer.searchTag) this.removed.push(transfer);
    }
  }

  async deleteStored(id: string): Promise<void> {
    const one = this.stored.find((stored) => stored.id === id);
    if (!one) return;
    if (await this.isBusyElsewhere(one.owner)) throw new Error("Another tab is working on it.");
    await this.store.forget(id, one.owner);
    this.unlist(id);
  }

  /** Reading everything again could take long: Chrome is busy for a while after many files. */
  private unlist(id: string): void {
    this.stored = this.stored.filter((stored) => stored.id !== id);
    this.judgeSpace();
  }

  /** Whether the offers that wait fit, which changes when something was deleted. */
  private judgeSpace(): void {
    this.changed();
    for (const transfer of this.transfers) {
      if (transfer instanceof Receiving) transfer.judgeSpace().catch(() => {});
    }
  }

  private async findStored(): Promise<void> {
    const all = await this.store.storedFiles();
    const areBusy = await Promise.all(all.map(({ owner }) => this.isBusyElsewhere(owner)));
    this.stored = all.filter((_, i) => !areBusy[i]);
    this.changed();
  }

  private async isBusyElsewhere(owner: string): Promise<boolean> {
    return (await this.tabs?.isBusyWith(owner)) ?? false;
  }

  // Sending

  /** Notices from now on who else could be taken for this device, until `connect` is done. */
  private choose(peer: IntroducedPeer): ChosenDevice {
    const chosen = new ChosenDevice(peer, this.ownRoom, this.introducer.peers);
    this.chosen.add(chosen);
    return chosen;
  }

  private async startSending(
    sending: Sending,
    peer: IntroducedPeer,
    chosen: ChosenDevice,
  ): Promise<void> {
    const key = await this.keyKnownTo(peer, sending.transfer);
    if (key && !sending.ended) {
      // The earlier one is still looking, or came back to this device by itself just now.
      this.replaceEarlier(
        (earlier) =>
          earlier.searchTag === key.tag ||
          (earlier !== sending && isSame(earlier, sending.transfer, peer)),
      );
      // It fits only what was sent under the id from then.
      if (!sending.isForgotten) sending.continueWith(key);
    }
    await this.connect(sending, peer, chosen);
  }

  /** The key of an earlier try at the same files, when this device knows it. */
  private async keyKnownTo(peer: IntroducedPeer, transfer: string): Promise<ReconnectKey | null> {
    const keys = await this.store.sendingKeys(transfer).catch(() => []);
    if (keys.length === 0) return null;
    return new Promise((resolve) => {
      const answered = (tag: string, from: string) => {
        const key = keys.find((kept) => kept.tag === tag);
        if (key && from === peer.id) finish(key);
      };
      const finish = (key: ReconnectKey | null) => {
        clearTimeout(timeout);
        this.asked.delete(answered);
        resolve(key);
      };
      const timeout = setTimeout(() => finish(null), ANSWER_TIME);
      this.asked.add(answered);
      for (const { tag } of keys) this.sendSignal(peer.id, { looking: tag });
    });
  }

  private async connect(
    sending: Sending,
    peer: IntroducedPeer,
    chosen: ChosenDevice,
  ): Promise<void> {
    try {
      const { connection, reached } = await this.reach(sending, peer, chosen);
      if (await sending.attach(new ControlStream(connection), reached)) return;
    } catch (error) {
      // While reconnecting there will be another try.
      if (!sending.searchTag) return sending.fail(error);
    } finally {
      this.seeking.delete(sending);
      this.chosen.delete(chosen);
    }
    this.unproven.add(peer.id);
    setTimeout(() => this.unproven.delete(peer.id), DISTRUST_FOR);
  }

  /**
   * A lost signal or a hiccup of the browser stops a connection from forming. So this tries again.
   * From the second try on the browser may ask for the camera, see `withOwnAddress`. Tries go on
   * meanwhile, because nobody may be there to answer.
   */
  private async reach(sending: Sending, peer: IntroducedPeer, chosen: ChosenDevice) {
    let camera: CameraQuestion | null = null;
    let opening: Connection | null = null;
    try {
      for (let tries = 1; ; tries++) {
        const { peers } = this.introducer;
        // An empty list says nothing: this page may just be connecting to the server again.
        const now = peers.length > 0 ? chosen.find(peers) : peer;
        if (!now) {
          if (this.introducer.isThere) throw new SilentError(this.shownName(peer));
          throw new Error(
            `The connection to ${peer.name} was interrupted. Choose it again, so that the files go to the right device.`,
          );
        }
        const { id, name } = now;
        const shown = this.shownName(now);
        const isAsking = camera?.isAllowed === null; // the card says so already
        const slow = setTimeout(() => !isAsking && sending.explain(slowText(shown)), SLOW_ANSWER);
        const isThere = await this.isThere(id);
        clearTimeout(slow);
        if (!isThere) throw new SilentError(shown);
        if (!isAsking) sending.explain(null);
        // It may get lost right after its answer.
        const watch = setTimeout(() => void this.isThere(id), ASK_AGAIN_AFTER);
        const wasAsking: boolean = camera?.isAllowed === null;
        try {
          const connection = this.openConnection(randomId(), now);
          opening = connection;
          this.opening.set(connection, id);
          await connection.offer();
          await connection.opened;
          this.opening.delete(connection);
          opening = null;
          return { connection, reached: { id, name } };
        } catch (error) {
          if (opening) this.opening.delete(opening);
          await pause(RETRY_AFTER);
          if (this.hasLeft(id)) throw new SilentError(shown);
          // Only right after the person tapped, and not when a computer that both reach has told
          // their addresses already.
          const mayAsk = !camera && !sending.searchTag && !now.device;
          const isHidden = mayAsk && (await isAddressHidden());
          if (sending.ended) throw error;
          if (isHidden) {
            camera = sending.askForCamera();
            // This try began without the address.
            camera.answered.then((isAllowed) => isAllowed && opening?.drop());
          }
          const isRefused = camera?.isAllowed === false;
          if (tries < CONNECT_TRIES || (wasAsking && !isRefused)) continue;
          throw isRefused ? new Error(NO_ADDRESS) : error;
        } finally {
          clearTimeout(watch);
        }
      }
    } finally {
      camera?.end();
    }
  }

  /** The same files to the same device continue, so an earlier row would be a second copy. */
  private replaceEarlier(isEarlier: (sending: Sending) => boolean): void {
    for (const earlier of this.sendings.filter(isEarlier)) {
      earlier.replace();
      this.hide(earlier);
    }
  }

  private get sendings(): Sending[] {
    this.removed = this.removed.filter(({ searchTag }) => searchTag !== null);
    return [...this.transfers.filter((t) => t instanceof Sending), ...this.removed];
  }

  private lookForLost(): void {
    for (const transfer of this.sendings) {
      if (!transfer.searchTag || this.seeking.has(transfer)) continue;
      for (const { id } of this.introducer.peers) {
        this.sendSignal(id, { looking: transfer.searchTag });
      }
    }
  }

  private found(tag: string, peer: IntroducedPeer): void {
    for (const answered of this.asked) answered(tag, peer.id);
    // Or one that never proves anything could take every turn by answering first.
    if (this.unproven.has(peer.id)) setTimeout(() => this.reconnect(tag, peer), OTHERS_FIRST);
    else this.reconnect(tag, peer);
  }

  private reconnect(tag: string, peer: IntroducedPeer): void {
    const sending = this.sendings.find(({ searchTag }) => searchTag === tag);
    if (!sending || this.seeking.has(sending)) return;
    this.seeking.add(sending);
    this.connect(sending, peer, this.choose(peer));
  }

  // Receiving

  private async answer(peer: IntroducedPeer, id: string, signal: ConnectionSignal): Promise<void> {
    const open = this.arriving.get(peer.id) ?? 0;
    const unanswered = this.transfers.filter(
      (t) => t.peer.id === peer.id && t.status === "waiting",
    );
    if (open + unanswered.length >= MAX_PER_PEER) return;
    this.arriving.set(peer.id, open + 1);
    let connection: Connection | undefined;
    let control: ControlStream | undefined;
    try {
      connection = this.openConnection(id, peer);
      connection.receive(signal);
      control = new ControlStream(connection);
      await connection.opened;
      let message = await within(OFFER_TIMEOUT, control.next());
      let known: Known | null = null;
      if (message?.type === "known") {
        known = await this.provenTransfer(control, message.proof);
        if (known) {
          const proof = await prove(known.key.secret, "receiver", control);
          control.send({ type: "known", proof });
          message = await within(OFFER_TIMEOUT, control.next());
        }
      }
      if (message?.type === "offer") await this.receiveOffer(peer, control, message, known);
      else control.close();
    } catch (error) {
      if (error instanceof StorageError) {
        control?.send({ type: "cancel", reason: "storage" });
        control?.close();
      } else if (error instanceof OfferError && control) this.refuse(peer, control);
      else connection?.drop(); // a stranger that does not follow the rules gets no attention
    } finally {
      const left = (this.arriving.get(peer.id) ?? 1) - 1;
      if (left > 0) this.arriving.set(peer.id, left);
      else this.arriving.delete(peer.id);
    }
  }

  private async receiveOffer(
    peer: IntroducedPeer,
    control: ControlStream,
    offer: Offer,
    proven: Known | null,
  ): Promise<void> {
    // The name of the transfer must fit its files, or stored chunks could be mixed up.
    if (offer.transfer !== (await fileListHash(offer.files))) {
      this.refuse(peer, control);
      return;
    }
    const { proof } = offer; // on a connection that came back only from an earlier version
    const known = proven ?? (proof ? await this.provenTransfer(control, proof) : null);
    if (known && !known.id.startsWith(transferName(offer))) {
      control.close();
      return;
    }
    const cameBack = known !== null && !offer.reconnect;
    const earlier = known && this.receiving(known.id);
    const goesOn = earlier?.accepted && (cameBack || !earlier.ended || earlier.status === "done");
    // Others can't keep an accepted transfer from going on: it counts its own new tries.
    if (!cameBack && (goesOn ? earlier.tries.isFull : this.takesNoMore)) {
      control.send({ type: "cancel", reason: "tries" });
      control.close();
      return;
    }
    let attempt: Try | null = null;
    if (!cameBack) attempt = goesOn ? earlier.tries.count() : this.countTry();
    control.checkNumber = cameBack
      ? known.checkNumber
      : await within(OFFER_TIMEOUT, agreeOnNumber(control, offer));
    if (goesOn) {
      earlier.peer = { id: peer.id, name: peer.name };
      earlier.continue(control, offer.reconnect).catch((error) => earlier.fail(error));
      return;
    }
    if (!known && !(await this.checkPin([peer.id, offer.device], control))) return;
    // Without proof it could be anyone, so it gets nothing to do with what is already here.
    const id = known?.id ?? `${transferName(offer)}-${randomId()}`;
    if (!(await this.takeOver(id, control))) {
      control.close();
      return;
    }
    // Nobody can fill the list with offers that came to nothing.
    for (const old of this.transfers) {
      if (old instanceof Receiving && old.peer.id === peer.id && old.ended && !old.accepted) {
        this.hide(old);
        if (old.snapshot.held > 0) this.findStored().catch(() => {});
      }
    }
    const receiving = new Receiving(
      id,
      { id: peer.id, name: peer.name },
      offer,
      this.store,
      this.downloadFile,
      known?.key ?? null,
      () => this.transferChanged(),
    );
    this.refusedFrom = null;
    this.show(receiving);
    if (attempt) this.tryGuard.forgive(attempt);
    receiving.ask(control).then(() => {
      if (!cameBack && !receiving.accepted && receiving.status !== "declined") this.countTry();
      // Again, because a lost connection can take a while to show.
      if (receiving.status === "done") this.endEarlierTries(receiving);
    });
  }

  /** Tells both people, because otherwise both would wait. */
  private refuse({ name }: IntroducedPeer, control: ControlStream): void {
    control.send({ type: "cancel", reason: "unclear" });
    control.close();
    // Any device can do this, under any name. So it can't bring the message up again and again.
    if (Date.now() - this.refusedAt < FORGET_AFTER) return;
    this.refusedAt = Date.now();
    this.refusedFrom = name;
    this.changed();
  }

  /**
   * Waits until no earlier try at the same transfer is busy. False when a newer offer came while
   * waiting: only the newest is shown.
   */
  private async takeOver(id: string, control: ControlStream): Promise<boolean> {
    this.newestOffers.set(id, control);
    for (let earlier = this.receiving(id); earlier; earlier = this.receiving(id)) {
      await earlier.stop();
      this.hide(earlier);
    }
    const newest = this.newestOffers.get(id) === control;
    if (newest) this.newestOffers.delete(id);
    return newest;
  }

  /** The earlier try whose key the sender knows too. */
  private async provenTransfer(control: ControlStream, proof: string): Promise<Known | null> {
    const open = this.transfers.filter((t) => t instanceof Receiving);
    const candidates = [
      ...open.map(({ id, reconnectKey, checkNumber }) => ({ id, key: reconnectKey, checkNumber })),
      ...(await this.store.transfers()).map(({ id, reconnect, checkNumber = null }) => ({
        id,
        key: reconnect,
        checkNumber,
      })),
    ];
    for (const known of candidates) {
      if (isSameSecret(proof, await prove(known.key.secret, "sender", control))) return known;
    }
    return null;
  }

  /** Offers that wait each have a number of their own, so they count too. */
  private get takesNoMore(): boolean {
    const waiting = this.transfers.filter((t) => t instanceof Receiving && t.status === "waiting");
    return this.tryGuard.recent + waiting.length >= REFUSE_AFTER;
  }

  private countTry() {
    setTimeout(() => this.changed(), FORGET_AFTER); // the warning may be over then
    const one = this.tryGuard.count();
    this.changed();
    return one;
  }

  private async checkPin(names: string[], control: ControlStream): Promise<boolean> {
    const pin = await this.getReceivePin();
    if (pin === null) {
      this.lookForLoss().catch(() => {});
      return true;
    }
    let wrong = false;
    while (!this.pinGuard.isBlocked(names)) {
      control.send({ type: "pinNeeded", wrong });
      const answer = await within(PIN_TIMEOUT, control.next());
      if (answer?.type !== "pin") {
        control.close();
        return false;
      }
      // Others may have been wrong on other connections while this one waited.
      if (this.pinGuard.isBlocked(names)) break;
      if (isSameSecret(answer.pin, pin)) return true;
      this.pinGuard.countWrong(names);
      wrong = true;
    }
    control.send({ type: "decline" });
    control.close();
    return false;
  }

  /** Someone lost us in the middle of a transfer. */
  private async answerLooking(tag: string, peer: IntroducedPeer): Promise<void> {
    const known =
      this.transfers.some((t) => t instanceof Receiving && t.reconnectKey.tag === tag) ||
      (await this.store.transfers()).some(({ reconnect }) => reconnect.tag === tag);
    if (known) this.sendSignal(peer.id, { here: tag });
  }

  // Connections

  private openConnection(id: string, peer: IntroducedPeer): Connection {
    const connection: Connection = new Connection(
      (signal) => this.sendSignal(peer.id, { connection: id, ...signal }),
      peer.address,
      () => this.connections.delete(id),
    );
    this.connections.set(id, { peer: peer.id, connection });
    return connection;
  }

  private dropConnections(): void {
    for (const { connection } of [...this.connections.values()]) connection.drop();
  }

  private sendSignal(to: string, signal: Signal): void {
    this.introducer.signal(to, signal);
  }

  private receiveSignal(from: string, signal: Signal): void {
    const peer = this.peer(from);
    if (!peer || typeof signal !== "object" || signal === null) return;
    if ("looking" in signal) this.answerLooking(signal.looking, peer).catch(() => {});
    else if ("here" in signal) this.found(signal.here, peer);
    else if ("connection" in signal) {
      const known = this.connections.get(signal.connection);
      if (known?.peer === from) known.connection.receive(signal);
      else if (!known && "description" in signal) this.answer(peer, signal.connection, signal);
    }
  }

  // Rooms and peers

  private async loadRooms(): Promise<void> {
    this.ownRoom = await this.remembered("own room");
    const rooms = await this.store.rooms();
    rooms.sort((a, b) => Number(b.used) - Number(a.used) || b.created - a.created);
    this.rooms = rooms.slice(0, MAX_ROOMS).map(({ room }) => room);
  }

  private peersChanged(): void {
    for (const chosen of this.chosen) chosen.look(this.introducer.peers);
    for (const [connection, id] of this.opening) if (this.hasLeft(id)) connection.drop();
    const met = new Set(this.introducer.peers.flatMap(({ rooms }) => rooms));
    this.markUsed(met).catch(() => {});
    this.lookForLost();
    this.changed();
  }

  private async markUsed(met: Set<string>): Promise<void> {
    if (met.size === 0) return;
    for (const room of await this.store.rooms()) {
      if (room.used || !met.has(room.room)) continue;
      await this.store.putRoom({ ...room, used: true });
      this.keptMark.set({ paired: true });
      await this.lookForLoss();
    }
  }

  private async isPaired(): Promise<boolean> {
    return (await this.store.rooms()).some(({ used }) => used);
  }

  /** Compares what is stored with what should be. */
  private async lookForLoss(): Promise<void> {
    const pin = (await this.getReceivePin()) !== null;
    const paired = await this.isPaired();
    const before = this.keptMark.get();
    const kept = { pin: before.pin || pin, paired: before.paired || paired };
    this.keptMark.set(kept);
    this.lost = { pin: kept.pin && !pin, paired: kept.paired && !paired };
    this.changed();
  }

  /** Tries until it works: on a full disk, or while the browser deletes it, it can't be opened. */
  private async readStored(): Promise<void> {
    clearTimeout(this.readAgain);
    try {
      await this.lookForLoss();
      this.isUnreadable = false;
    } catch {
      this.isUnreadable = true;
      if (this.look === undefined) return;
      this.readAgain = setTimeout(() => this.readStored().catch(() => {}), READ_AGAIN_AFTER);
      return;
    } finally {
      this.changed();
    }
    this.findStored().catch(() => {}); // it asks the other tabs, and nothing waits for it
    await this.loadRooms();
    this.introducer.greet();
  }

  private get warning(): string | null {
    if (this.isUnreadable) return UNREADABLE;
    if (this.takesNoMore) return TOO_MANY;
    return this.tryGuard.isSuspicious ? VANISHING : null;
  }

  private shownName(peer: { id: string; name: string }): string {
    return this.introducer.shownName?.(peer) ?? peer.name;
  }

  private peer(id: string): IntroducedPeer | undefined {
    return this.introducer.peers.find((peer) => peer.id === id);
  }

  /** Sending needs no space, so it goes on without. The next one tries to keep the id again. */
  private ownId(): Promise<OwnId> {
    this.device ??= this.remembered("device", this.newDevice).then(
      (id) => ({ id, isKept: true }),
      () => {
        this.device = null;
        return { id: this.newDevice, isKept: false };
      },
    );
    return this.device;
  }

  /** Something random that stays the same in this browser. */
  private async remembered(name: string, id = randomId()): Promise<string> {
    const known = await this.store.setting(name);
    if (known) return known;
    await this.store.setSetting(name, id);
    return id;
  }

  // The list of transfers

  private transfer(id: string): Sending | Receiving | undefined {
    return this.transfers.find((transfer) => transfer.id === id);
  }

  private receiving(id: string): Receiving | undefined {
    const transfer = this.transfer(id);
    return transfer instanceof Receiving ? transfer : undefined;
  }

  private show(transfer: Sending | Receiving): void {
    this.transfers = [transfer, ...this.transfers];
    this.changed();
  }

  private hide(transfer: Sending | Receiving): void {
    this.transfers = this.transfers.filter((other) => other !== transfer);
    this.changed();
  }

  /** Something other than progress changed. Progress is shown by a timer. */
  private transferChanged(): void {
    const busy = this.transfers.some(({ status }) => status === "active" || status === "saving");
    this.wakeLock.hold(busy);
    if (busy) this.redraw ??= setInterval(() => this.showProgress(), REDRAW_EVERY);
    else {
      clearInterval(this.redraw);
      this.redraw = undefined;
    }
    this.changed();
  }

  private showProgress(): void {
    for (const transfer of this.transfers) transfer.measure();
    this.changed();
  }

  /** One that files go to or come from is there, but may be too busy to say so. */
  private async isThere(peerId: string): Promise<boolean> {
    const isBusy = this.transfers.some(
      ({ peer, status }) => peer.id === peerId && (status === "active" || status === "saving"),
    );
    return isBusy || ((await this.introducer.isThere?.(peerId)) ?? true);
  }

  /** Without a server, whoever is not listed is gone. With one, the list may only be late. */
  private hasLeft(peerId: string): boolean {
    return this.introducer.isThere !== undefined && !this.peer(peerId);
  }

  private readonly onWake = () => {
    if (document.visibilityState === "hidden") return;
    // Phones stop a page that is out of sight, and its connections may have ended meanwhile.
    for (const { id } of this.introducer.peers) {
      if (!this.transfers.some((t) => t.peer.id === id && t.isConnected)) void this.isThere(id);
    }
    this.introducer.hurry();
    this.wakeLock.renew();
    if (this.isUnreadable) this.readStored().catch(() => {});
  };

  private readonly onPageHide = () => this.dropConnections();
}

/** What the person set up, not files. */
const saved = (writing: Promise<void>): Promise<void> =>
  writing.catch((cause) => {
    throw new Error(
      "This could not be saved. The disk of this device may be full: free some up and try again.",
      { cause },
    );
  });

/** The same for every try. Not a secret: everyone who was sent these files knows it. */
const transferName = ({ device, transfer }: Offer) => `${device}-${transfer}`;

const pause = (time: number) => new Promise<void>((resolve) => setTimeout(resolve, time));
