/** Calls to the server, as described in docs/protocol.md. */

export interface Info {
  mode: "server" | "introducer";
  name: string;
  version: string;
  pinRequired: boolean;
  /** The name of this device, when it connected without a PIN before and now has to enter it. */
  knownAs: string | null;
}

export interface Device {
  id: string;
  name: string;
  owner: boolean;
  online: boolean;
}

export type Recipient =
  { kind: "computer" } | { kind: "everyone" } | { kind: "device"; id: string };

export interface Transfer {
  id: string;
  /** null when the computer itself offers the files. */
  sender: string | null;
  recipient: Recipient;
  label: string;
  files: number;
  size: number;
  received: number;
  /** Nothing more to send. Not the same as saved: see `problems`. */
  complete: boolean;
  /** How many files the computer could not save. It keeps trying. */
  problems: number;
  /** The name of the one file or folder in the save folder, which may have got a number. */
  savedAs: string | null;
  created: number;
  /** The other devices whose browser received all of it. Only the sender is told, and only of this run. */
  downloadedBy?: string[];
  /** Some of it arrived just now. Missing when the computer runs an older version. */
  sending?: boolean;
}

export interface ServerState {
  me: Device;
  computer: string;
  /** The name of the folder it saves into. The whole path is in the settings, for the owner. */
  saveFolder: string;
  devices: Device[];
  transfers: Transfer[];
  nearby: { name: string; url: string }[];
  /** Why this computer can save nothing right now. Only its owner is told. */
  saveProblem: string | null;
}

export interface Settings {
  pin: string | null;
  saveDir: string;
  urls: string[];
  qr: string;
}

export interface FileInfo {
  path: string;
  size: number;
  modified: number;
}

export interface StoredFile {
  index: number;
  path: string;
  size: number;
  complete: boolean;
  /** Why it could not be saved, as a sentence. */
  problem?: string;
  /** Its path in the save folder, when it is another one. */
  savedAs?: string;
}

/** Chunks still to be sent, per file index. */
export type Missing = [file: number, chunks: number[]][];

export interface TransferProgress {
  transfer: Transfer;
  missing: Missing;
}

export interface Credentials {
  pin?: string;
  join?: string;
  owner?: string;
}

export class ApiError extends Error {
  constructor(
    /** 0 when the server could not be reached. */
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const unreachable = () =>
  new ApiError(
    0,
    "unreachable",
    "Can’t reach the computer. Check that both are on the same Wi-Fi.",
  );

/** Long enough for a slow disk, short enough to notice that Wi-Fi went away. */
const STALL_MS = 30_000;

function errorFrom(status: number, body: string): ApiError {
  try {
    const { code, message } = JSON.parse(body);
    return new ApiError(status, String(code), String(message));
  } catch {
    return new ApiError(status, "internal", `Something went wrong (${status}).`);
  }
}

async function call<T>(
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  let response: Response;
  let text: string;
  // Not AbortSignal.any and .timeout, which phones from before 2024 don't have.
  const stopper = new AbortController();
  const stop = () => stopper.abort();
  const stalled = setTimeout(stop, STALL_MS);
  signal?.addEventListener("abort", stop);
  if (signal?.aborted) stop();
  try {
    response = await fetch(path, {
      method,
      signal: stopper.signal,
      ...(body !== undefined && {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    });
    text = await response.text();
  } catch {
    throw unreachable();
  } finally {
    clearTimeout(stalled);
    signal?.removeEventListener("abort", stop);
  }
  if (!response.ok) throw errorFrom(response.status, text);
  return (text ? JSON.parse(text) : undefined) as T;
}

const transferPath = (id: string) => `/api/transfers/${encodeURIComponent(id)}`;

export const getInfo = () => call<Info>("GET", "/api/info");
export const pair = (name: string, credentials: Credentials) =>
  call<{ device: Device }>("POST", "/api/pair", { name, ...credentials });
export const rename = (name: string) => call<Device>("PUT", "/api/me", { name });
export const getState = () => call<ServerState>("GET", "/api/state");
export const getSettings = () => call<Settings>("GET", "/api/settings");
export const setPin = (pin: string | null) => call<Settings>("PUT", "/api/settings", { pin });
export const forgetDevice = (id: string) =>
  call<void>("DELETE", `/api/devices/${encodeURIComponent(id)}`);
export const getFiles = (id: string) => call<StoredFile[]>("GET", `${transferPath(id)}/files`);
export const deleteTransfer = (id: string) => call<void>("DELETE", transferPath(id));
export const beginTransfer = (recipient: Recipient, files: FileInfo[]) =>
  call<TransferProgress>("POST", "/api/transfers", { recipient, files });
export const getTransfer = (id: string, signal?: AbortSignal) =>
  call<TransferProgress>("GET", transferPath(id), undefined, signal);

export const fileUrl = (id: string, index: number) => `${transferPath(id)}/files/${index}`;
export const zipUrl = (id: string) => `${transferPath(id)}/zip`;

/** Sends one request of file data. XMLHttpRequest, because fetch does not report upload progress. */
export function sendFrames(
  id: string,
  body: Blob,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    let stalled: ReturnType<typeof setTimeout>;
    const watchForStall = () => {
      clearTimeout(stalled);
      stalled = setTimeout(() => request.abort(), STALL_MS);
    };
    const abort = () => request.abort();
    request.open("POST", `${transferPath(id)}/chunks`);
    request.setRequestHeader("Content-Type", "application/octet-stream");
    request.upload.onprogress = (event) => {
      watchForStall();
      onProgress(event.loaded / event.total);
    };
    request.onload = () =>
      request.status < 300 ? resolve() : reject(errorFrom(request.status, request.responseText));
    request.onerror = () => reject(unreachable());
    request.onabort = () => reject(unreachable());
    request.onloadend = () => {
      clearTimeout(stalled);
      signal.removeEventListener("abort", abort);
    };
    if (signal.aborted) return reject(unreachable());
    signal.addEventListener("abort", abort);
    watchForStall();
    request.send(body);
  });
}
