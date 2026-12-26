import {
  ApiError,
  type Credentials,
  deleteTransfer,
  getState,
  pair,
  type Recipient,
  rename,
  type ServerState,
} from "./api";
import { freeName, saveName } from "./device-name";
import type { OutgoingFile } from "./direct";
import { type Gone, updateGone } from "./gone";
import { Observable } from "./observable";
import { OtherTabs, type Sending } from "./other-tabs";
import { Upload } from "./upload";

const POLL_MS = 1500;
/** Still often enough for other devices to see this one as online. */
const HIDDEN_POLL_MS = 5000;

/** This device's session with the server: what the server knows, and what we are sending. */
export class Session extends Observable {
  state: ServerState | null = null;
  uploads: Upload[] = [];
  /** Was on its way to this device when the page last saw it. */
  gone: Gone[] = [];
  signedOut = false;
  reachable = true;
  /** When the computer was asked for the state above. */
  stateAskedAt = 0;

  private timer: ReturnType<typeof setTimeout> | undefined;
  private refreshes = 0;
  private readonly removedHere = new Set<string>();
  /** Files that changed go on as a new transfer. The computer may list the old one a while longer. */
  private readonly replaced = new Set<string>();
  private otherTabs: OtherTabs | null = null;

  start(): void {
    document.addEventListener("visibilitychange", this.onVisible);
    const otherTabs = new OtherTabs(
      () => this.ownSending(),
      () => this.changed(),
    );
    this.otherTabs = otherTabs;
    addEventListener("pagehide", () => otherTabs.leave());
    void this.refresh();
  }

  async pair(name: string, credentials: Credentials): Promise<void> {
    await pair(name, credentials);
    saveName(name);
    this.signedOut = false;
    await this.refresh();
    await this.avoidTakenName();
    for (const upload of this.uploads) {
      if (upload.waitsForSession) void upload.start();
    }
  }

  /** Two new phones may have made up the same name. The one that comes later takes another. */
  private async avoidTakenName(): Promise<void> {
    if (!this.state) return;
    const { me, devices } = this.state;
    const taken = devices.filter(({ id }) => id !== me.id).map(({ name }) => name);
    const free = freeName(me.name, taken);
    // The numbers that tell them apart are good enough when this fails.
    if (free !== me.name) await this.rename(free).catch(() => {});
  }

  async rename(name: string): Promise<void> {
    await rename(name);
    saveName(name);
    await this.refresh();
  }

  /** `unfinished` is the transfer these files should continue. */
  send(recipient: Recipient, files: OutgoingFile[], unfinished?: string): void {
    const upload = new Upload(recipient, files, this.signOut);
    let old = unfinished;
    upload.subscribe(() => {
      if (old && upload.transfer) {
        // The files changed meanwhile, so the old transfer can never finish.
        if (upload.transfer.id !== old) this.removeReplaced(old);
        old = undefined;
      }
      this.replaceOlder(upload);
      this.changed();
    });
    this.uploads = [upload, ...this.uploads];
    void upload.start();
    this.changed();
  }

  private removeReplaced(id: string): void {
    this.replaced.add(id);
    this.dropFromList(id);
    // If it is still there, the person has to be able to stop it.
    deleteTransfer(id).catch(() => this.replaced.delete(id));
  }

  private dropFromList(id: string): void {
    if (!this.state) return;
    const transfers = this.state.transfers.filter((transfer) => transfer.id !== id);
    this.state = { ...this.state, transfers };
  }

  dismiss(upload: Upload): void {
    this.uploads = this.uploads.filter((other) => other !== upload);
    this.changed();
  }

  /** Stops or removes something that came to this device. */
  async removeReceived(id: string): Promise<void> {
    // Before the answer, because the list may be there first.
    this.removedHere.add(id);
    try {
      await deleteTransfer(id);
    } catch (error) {
      this.removedHere.delete(id);
      throw error;
    }
    // `bumblebee send` stops after its last offer, so there may be no newer list.
    this.dropFromList(id);
    await this.refresh();
  }

  dismissGone(id: string): void {
    this.gone = this.gone.filter(({ transfer }) => transfer.id !== id);
    this.changed();
  }

  /** Another tab of this browser has the files of this transfer and goes on with it. */
  otherTabSending(transfer: string): Sending | undefined {
    return this.otherTabs?.find(transfer);
  }

  async refresh(): Promise<void> {
    clearTimeout(this.timer);
    this.otherTabs?.ask();
    const refresh = ++this.refreshes;
    const askedAt = Date.now();
    try {
      const state = await getState();
      if (refresh !== this.refreshes) return;
      this.gone = updateGone(this.gone, this.state, state, this.removedHere);
      this.state = state;
      for (const id of this.replaced) this.dropFromList(id);
      this.stateAskedAt = askedAt;
      this.reachable = true;
      this.signedOut = false;
      const known = new Set(state.transfers.map((transfer) => transfer.id));
      this.uploads = this.uploads.filter(
        ({ transfer, finishedAt }) =>
          !transfer || !finishedAt || known.has(transfer.id) || finishedAt >= askedAt,
      );
    } catch (error) {
      if (refresh !== this.refreshes) return;
      if (error instanceof ApiError && error.status === 401) return this.signOut();
      this.reachable = false;
    }
    this.timer = setTimeout(() => this.refresh(), document.hidden ? HIDDEN_POLL_MS : POLL_MS);
    this.changed();
  }

  private ownSending(): Sending[] {
    return this.uploads.flatMap(({ transfer, status }) =>
      transfer && status !== "done" && status !== "cancelled"
        ? [{ transfer: transfer.id, paused: status === "paused" || status === "failed" }]
        : [],
    );
  }

  private signOut = (): void => {
    clearTimeout(this.timer);
    this.refreshes++;
    this.signedOut = true;
    for (const upload of this.uploads) upload.sessionEnded();
    this.changed();
  };

  private onVisible = (): void => {
    if (!document.hidden && !this.signedOut) void this.refresh();
  };

  /** Choosing the same files again continues the same transfer, so one upload is enough. */
  private replaceOlder(upload: Upload): void {
    const id = upload.transfer?.id;
    const index = this.uploads.indexOf(upload);
    if (!id || index < 0) return;
    // Newest first.
    const older = this.uploads.slice(index + 1).filter((other) => other.transfer?.id === id);
    this.uploads = this.uploads.filter((other) => !older.includes(other));
    for (const other of older) other.abandon();
  }
}
