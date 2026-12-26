import { DirectMode, type Introduce } from "./direct";
import type { DeletedSpace } from "./space";
import type { StoredFiles } from "./store";

export type { DeletedSpace, StoredFiles };

/**
 * Direct mode: devices send to each other over WebRTC. See docs/protocol.md.
 *
 * This file is the contract with the UI, which imports nothing else from this folder.
 */

export interface Peer {
  id: string;
  name: string;
  /** Which of the computer's devices it is. Tabs of one device share it, the one in use first. */
  device: string | null;
  /** It said that it is not a phone. A server doesn't tell. */
  computer?: boolean;
  /** Tells it apart from others that have, or had, its name. Only between devices connected by codes. */
  mark?: string;
  /** Devices of its name that had left when it came. Nothing proves that it is one of them. */
  couldBe?: string[];
  /** The server put us together because we are on the same network. */
  nearby: boolean;
  /** We share a remembered pairing. */
  paired: boolean;
}

export type DirectStatus =
  | "connecting"
  | "waiting" // the other person has not answered yet
  | "pinNeeded"
  | "active"
  | "paused"
  | "reconnecting"
  | "saving"
  | "done"
  | "declined"
  | "cancelled"
  | "failed";

export interface DirectTransfer {
  id: string;
  direction: "send" | "receive";
  peer: { id: string; name: string };
  label: string;
  files: number;
  size: number;
  /** Bytes safely stored by the receiver, including earlier sessions. */
  transferred: number;
  /** Bytes per second over the last few seconds. */
  speed: number;
  status: DirectStatus;
  /** Both people see the same number when nobody sits in between. */
  checkNumber: string | null;
  /** The other page didn't take part in making a number, so there is nothing to compare. */
  numberMissing: boolean;
  /** Set when status is "failed", "waiting" without enough space, "connecting" while the browser asks for something, "pinNeeded" after a wrong PIN, "reconnecting" in vain, or while one side waits for space ("connecting" and "active", on the sender "waiting" and "active"). */
  message: string | null;
  /**
   * Why it failed before the other device could accept it: its page didn't answer, the two never got
   * a connection, or they lost it. `filesOf` still has the files.
   */
  unsent: "silent" | "unreached" | "lost" | null;
  /**
   * Where accepted files go: into the folder the person chose, or to the browser's downloads. The
   * browser may ask about a download first, and nobody can see what the person answers.
   */
  savedTo: "folder" | "downloads" | null;
  /**
   * This browser has no space for it. While it waits, `message` says why, and only a chosen folder
   * can take it.
   */
  lacksSpace: boolean;
  /** Bytes that would have to be free on top, when that is known, or 0. */
  shortBy: number;
  /**
   * A device of the same name whose files of the same names, sizes and dates have arrived. Maybe it
   * started again, and this one isn't needed any more. Nobody can be sure.
   */
  arrivedFrom: { id: string; name: string } | null;
  /** Bytes that this browser still keeps of one that ended. `dismiss` deletes them. */
  held: number;
  /**
   * Set while sending when this browser could not note it. Then the same files
   * start from the beginning after a reload.
   */
  isForgotten: boolean;
}

export interface OutgoingFile {
  path: string;
  file: File;
}

export interface DirectState {
  online: boolean;
  peers: Peer[];
  transfers: DirectTransfer[];
  /** Something the person should know, whatever they are doing. */
  warning: string | null;
  /** The name of a device whose offer this page could not take, until the person has read it. */
  refusedFrom: string | null;
  /** What arrived before the page was reloaded and still takes space in the browser. */
  stored: StoredFiles[];
  deletedSpace: DeletedSpace;
  /** The browser deleted what was stored here. Says what the person has to set up again. */
  lost: string | null;
}

export interface PairingCode {
  code: string;
  link: string;
  /** Devices that used the code or the link and are connected. A link works more than once. */
  usedBy(): Peer[];
}

export interface Direct {
  readonly state: DirectState;
  /** Calls back after every change. Returns a function that stops it. */
  subscribe(listener: () => void): () => void;
  start(): void;
  stop(): void;
  setName(name: string): void;
  /** Ask senders for this PIN. Remembered on this device; null turns it off. */
  setReceivePin(pin: string | null): Promise<void>;
  getReceivePin(): Promise<string | null>;
  /** Deletes one of `stored`. */
  deleteStored(id: string): Promise<void>;
  /** The person has read `refusedFrom`. */
  confirmRefused(): void;
  /** The person has read `lost`. */
  confirmLost(): void;
  /** A code to type, and a link (for a QR code) that pairs the other device. */
  createCode(): Promise<PairingCode>;
  /** Throws an Error with a message for people when the code is wrong. */
  useCode(code: string): Promise<void>;
  useLink(room: string): Promise<void>;
  /** Forget a remembered pairing. */
  unpair(peerId: string): Promise<void>;
  /** Choosing the same files again continues an unfinished transfer. */
  send(peerId: string, files: OutgoingFile[]): Promise<void>;
  /** Without a folder, the browser downloads the file, or a zip when there are several. */
  accept(id: string, folder?: FileSystemDirectoryHandle): Promise<void>;
  decline(id: string): void;
  /** Of a send, also after it failed. */
  filesOf(id: string): OutgoingFile[];
  submitPin(id: string, pin: string): void;
  pause(id: string): void;
  resume(id: string): void;
  /** Cancelling or declining what someone sends also deletes what arrived of it. */
  cancel(id: string): void;
  /** Hand what was received to the browser's downloads once more. */
  downloadAgain(id: string): void;
  /** Remove a finished transfer from the list and delete what is stored for it. */
  dismiss(id: string): Promise<void>;
}

/** Without `introduce`, the server that this page is from tells devices about each other. */
export function createDirect({ name, introduce }: { name: string; introduce?: Introduce }): Direct {
  return new DirectMode(name, undefined, undefined, introduce);
}
