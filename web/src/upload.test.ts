import { expect, test, vi } from "vitest";
import { ApiError, type FileInfo, type Missing, type Recipient, type Transfer } from "./api";
import { CHUNK_SIZE } from "./chunk";
import type { OutgoingFile } from "./direct";
import { batches, Upload, uploadCalls } from "./upload";

const HEADER = 44;
/** Large files are really hashed, which can take seconds while other programs are running. */
const BUSY_MACHINE = 20_000;
vi.setConfig({ testTimeout: 2 * BUSY_MACHINE });
const toComputer: Recipient = { kind: "computer" };

/** Remembers which chunks arrived, like the real server. */
class FakeServer {
  received = new Set<string>();
  requests: string[][] = [];
  running = 0;
  begun = 0;
  deleted: string[] = [];
  /** Errors to answer the next requests with. */
  errors: ApiError[] = [];
  /** The computer has all data but can't save the file under its name. */
  cannotSave = false;
  asked = 0;
  /** Holds every request after this many until it is aborted. */
  hangAfter = Number.POSITIVE_INFINITY;
  private saved = true;
  private files: FileInfo[] = [];

  readonly calls: typeof uploadCalls = {
    ...uploadCalls,
    beginTransfer: async (_recipient, files) => {
      this.begun++;
      this.files = files;
      const { transfer, missing } = this.progress();
      const unsaved = !transfer.complete && missing.every(([, chunks]) => chunks.length === 0);
      if (unsaved && this.cannotSave) throw cannotSave();
      this.saved = !this.cannotSave;
      return this.progress();
    },
    getTransfer: async () => {
      if (++this.asked > 100) throw new ApiError(400, "", "asked again and again");
      return this.progress();
    },
    deleteTransfer: async (id) => {
      this.deleted.push(id);
    },
    sendFrames: async (_id, body, onProgress, signal) => {
      this.running++;
      try {
        onProgress(0.5);
        const keys = await readKeys(body);
        if (this.requests.length >= this.hangAfter) {
          await new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(new ApiError(0, "", "gone"))),
          );
        }
        const error = this.errors.shift();
        if (error) throw error;
        this.requests.push(keys);
        for (const key of keys) this.received.add(key);
        this.saved = !this.cannotSave;
        if (this.cannotSave) throw cannotSave();
      } finally {
        this.running--;
      }
    },
  };

  private progress() {
    const missing: Missing = [];
    this.files.forEach(({ size }, file) => {
      const chunks = Array.from({ length: Math.ceil(size / CHUNK_SIZE) }, (_, chunk) => chunk);
      const left = chunks.filter((chunk) => !this.received.has(`${file}:${chunk}`));
      if (left.length > 0 || !this.saved) missing.push([file, left]);
    });
    const transfer = { id: "t1", complete: missing.length === 0 } as Transfer;
    return { transfer, missing };
  }
}

async function readKeys(body: Blob): Promise<string[]> {
  const view = new DataView(await body.arrayBuffer());
  const keys: string[] = [];
  for (let at = 0; at < view.byteLength; at += HEADER + view.getUint32(at + 8, true)) {
    keys.push(`${view.getUint32(at, true)}:${view.getUint32(at + 4, true)}`);
  }
  return keys;
}

const file = (path: string, size: number): OutgoingFile => ({
  path,
  file: new File([new Uint8Array(size)], path),
});

function setup(files: OutgoingFile[]) {
  const server = new FakeServer();
  const signedOut = vi.fn();
  const upload = new Upload(toComputer, files, signedOut, server.calls);
  return { server, upload, signedOut };
}

const cannotSave = () => new ApiError(500, "internal", "can’t save");
const lost = () => new ApiError(0, "unreachable", "lost");

test("small files share a request, large files go one chunk at a time", () => {
  const sizes = [10, 20, CHUNK_SIZE * 2 + 5, 30];
  const all: Missing = [
    [0, [0]],
    [1, [0]],
    [2, [0, 1, 2]],
    [3, [0]],
  ];
  const grouped = [...batches(all, sizes)].map((batch) => batch.map((p) => `${p.file}:${p.chunk}`));
  expect(grouped).toEqual([["0:0", "1:0"], ["2:0"], ["2:1"], ["2:2", "3:0"]]);
});

test("ten thousand tiny files need few requests", () => {
  const missing: Missing = Array.from({ length: 10_000 }, (_, index) => [index, [0]]);
  expect([...batches(missing, Array(10_000).fill(100))]).toHaveLength(40);
});

test("sends everything", async () => {
  const { server, upload } = setup([file("big", CHUNK_SIZE * 5 + 1), file("empty", 0)]);
  await upload.start();
  expect(upload.status).toBe("done");
  expect(upload.transferred).toBe(upload.size);
  expect(server.received.size).toBe(6);
});

test("after a lost connection only what is missing is sent again", async () => {
  const { server, upload } = setup([file("big", CHUNK_SIZE * 3)]);
  server.errors = [lost()];
  const seen = new Set<string>();
  upload.subscribe(() => seen.add(upload.status));
  await upload.start();
  expect(seen).toContain("waiting");
  expect(upload.status).toBe("done");
  expect(server.begun).toBe(1);
  expect(server.requests.flat().sort()).toEqual(["0:0", "0:1", "0:2"]);
});

test("a file that got longer is not cut off", async () => {
  const log = file("log.txt", 10);
  const { server, upload } = setup([log]);
  Object.defineProperty(log.file, "size", { value: 30 });
  await upload.start();
  expect(upload.status).toBe("failed");
  expect(upload.message).toMatch(/“log.txt” was changed/);
  expect(server.received.size).toBe(0);
});

test("damaged data is sent again at once, but not forever", async () => {
  const damaged = () => new ApiError(422, "checksum_mismatch", "damaged");
  const once = setup([file("a", 10)]);
  once.server.errors = [damaged()];
  await once.upload.start();
  expect(once.upload.status).toBe("done");

  const always = setup([file("a", 10)]);
  always.server.errors = Array.from({ length: 10 }, damaged);
  await always.upload.start();
  expect(always.upload.status).toBe("failed");
});

test("sends four requests at a time; pause stops them and resuming goes on", async () => {
  const { server, upload } = setup([file("a", CHUNK_SIZE * 5)]);
  server.hangAfter = 1;
  const first = upload.start();
  await vi.waitFor(() => expect(server.running).toBe(4), BUSY_MACHINE);
  upload.pause();
  await first;
  expect(upload.status).toBe("paused");
  expect(server.running).toBe(0);
  expect(upload.transferred).toBe(CHUNK_SIZE);

  server.hangAfter = Number.POSITIVE_INFINITY;
  await upload.start();
  expect(upload.status).toBe("done");
  expect(server.begun).toBe(1);
});

test("cancel deletes the transfer on the server", async () => {
  const { server, upload } = setup([file("a", 10)]);
  server.hangAfter = 0;
  const running = upload.start();
  await vi.waitFor(() => expect(server.running).toBe(1));
  await upload.cancel();
  await running;
  expect(upload.status).toBe("cancelled");
  expect(server.deleted).toEqual(["t1"]);
});

test.each([
  [404, "cancelled"],
  [507, "failed"],
  [400, "failed"],
])("error %i ends the upload as %s", async (status, result) => {
  const { server, upload } = setup([file("a", 10)]);
  server.errors = [new ApiError(status, "", "no")];
  await upload.start();
  expect(upload.status).toBe(result);
  expect(upload.message).not.toBeNull();
});

test("a lost session asks to pair, then begins anew", async () => {
  const { server, upload, signedOut } = setup([file("a", 10)]);
  server.errors = [new ApiError(401, "unauthorized", "no")];
  await upload.start();
  expect(signedOut).toHaveBeenCalledOnce();
  await upload.start();
  expect(upload.status).toBe("done");
  expect(server.begun).toBe(2);
});

test("a file that can no longer be read says which one", async () => {
  const gone = file("gone.txt", 10);
  gone.file.slice = () => {
    throw new DOMException("changed", "NotReadableError");
  };
  const { upload } = setup([gone]);
  await upload.start();
  expect(upload.status).toBe("failed");
  expect(upload.message).toContain("gone.txt");
});

test("a file that could not be saved is tried again with pauses, until it works", async () => {
  vi.useFakeTimers();
  try {
    const { server, upload } = setup([file("a", 10)]);
    server.cannotSave = true;
    const running = upload.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(upload.status).toBe("waiting");
    expect(upload.message).toBe("can’t save");
    expect(server.asked).toBeLessThan(10);

    server.cannotSave = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(upload.status).toBe("done");
    await running;
    expect(server.requests).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

test("why the computer refuses files stays on the screen until one arrives again", async () => {
  vi.useFakeTimers();
  try {
    const { server, upload } = setup([file("a", 10)]);
    const gone = () => new ApiError(503, "save_folder_missing", "no folder");
    server.errors = [gone(), gone(), gone()];
    const seen: string[] = [];
    upload.subscribe(() => {
      const now = `${upload.status} ${upload.message} ${upload.transferred}`;
      if (seen.at(-1) !== now) seen.push(now);
    });
    const running = upload.start();
    await vi.advanceTimersByTimeAsync(20_000);
    await running;
    const first = seen.indexOf("waiting no folder 0");
    expect(seen.slice(first)).toEqual(["waiting no folder 0", "sending null 10", "done null 10"]);
  } finally {
    vi.useRealTimers();
  }
});

test("after a lost connection it says at once that it is sending again", async () => {
  const { server, upload } = setup([file("a", 10)]);
  server.errors = [lost()];
  const seen = new Set<string>();
  upload.subscribe(() => seen.add(`${upload.status} ${upload.transferred}`));
  await upload.start();
  expect(seen).toContain("waiting 0");
  expect(seen).toContain("sending 5");
});

test("a transfer that is just being finished is not begun a second time", async () => {
  const { server, upload } = setup([file("a", 10)]);
  const { getTransfer } = server.calls;
  let asked = 0;
  server.errors = [lost()];
  server.calls.getTransfer = async (...args) => {
    // The computer looked at the transfer just before the last piece was done, and at what is
    // missing just after.
    if (++asked === 1) return { transfer: { id: "t1", complete: false } as Transfer, missing: [] };
    server.received.add("0:0");
    return getTransfer(...args);
  };
  await upload.start();
  expect(upload.status).toBe("done");
  expect(server.begun).toBe(1);
  expect(server.requests).toEqual([]);
});

test.each(["cancel", "pause, cancel", "pause, answer, cancel"])(
  "a transfer whose id arrives late is deleted: %s",
  async (steps) => {
    const { server, upload } = setup([file("a", 10)]);
    const { beginTransfer } = server.calls;
    let answer = () => {};
    server.calls.beginTransfer = async (...args) => {
      await new Promise<void>((resolve) => {
        answer = resolve;
      });
      return beginTransfer(...args);
    };
    const running = upload.start();
    if (steps.includes("pause")) upload.pause();
    if (steps.includes("answer")) {
      answer();
      await running;
    }
    const cancelling = upload.cancel();
    answer();
    await Promise.all([running, cancelling]);
    expect(upload.status).toBe("cancelled");
    expect(server.deleted).toEqual(["t1"]);
    expect(server.requests).toEqual([]);
  },
);

test("works in browsers without AbortSignal.any", async () => {
  vi.stubGlobal("AbortSignal", class {});
  try {
    const { upload } = setup([file("a", CHUNK_SIZE * 2)]);
    await upload.start();
    expect(upload.status).toBe("done");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("a recipient this computer does not know is not called a stop", async () => {
  const { server, upload } = setup([file("a", 10)]);
  server.calls.beginTransfer = async () => {
    throw new ApiError(404, "not_found", "no");
  };
  await upload.start();
  expect(upload.status).toBe("failed");
  expect(upload.message).toContain("Choose who to send to");
});
