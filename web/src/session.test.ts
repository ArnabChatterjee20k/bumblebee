import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Session } from "./session";

const json = (value: unknown) => new Response(JSON.stringify(value));
const files = () => [{ path: "a", file: new File([new Uint8Array(10)], "a") }];

/** Every pairing gives a new device, which knows nothing of the transfers of the one before. */
let device = 0;
let begun = 0;
let reachable = true;
let connected = true;

beforeEach(() => {
  device = 1;
  begun = 0;
  reachable = true;
  connected = true;
  vi.stubGlobal("document", { hidden: false, addEventListener: () => {} });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  vi.stubGlobal("fetch", async (path: string, { method }: RequestInit) => {
    if (!reachable) throw new TypeError("gone");
    if (path === "/api/pair") {
      device++;
      connected = true;
      return json({ device: {} });
    }
    if (!connected) return new Response("{}", { status: 401 });
    if (path === "/api/state") return json({ me: {}, devices: [], transfers: [] });
    const mine = `/api/transfers/of-${device}`;
    if (method === "POST") begun++;
    else if (path !== mine) return new Response("{}", { status: 404 });
    return json({ transfer: { id: `of-${device}` }, missing: [[0, [0]]] });
  });
  vi.stubGlobal(
    "XMLHttpRequest",
    class {
      upload = {};
      onabort = () => {};
      onloadend = () => {};
      open() {}
      setRequestHeader() {}
      send() {}
      abort() {
        this.onabort();
        this.onloadend();
      }
    },
  );
});

afterEach(() => vi.unstubAllGlobals());

async function sending() {
  const session = new Session();
  await session.refresh();
  session.send({ kind: "computer" }, files());
  const upload = session.uploads[0];
  if (!upload) throw new Error("nothing is sent");
  await vi.waitFor(() => expect(upload.status).toBe("sending"));
  return { session, upload };
}

test("a paused upload stays paused when connected again, and then goes on", async () => {
  const { session, upload } = await sending();
  upload.pause();
  connected = false;
  await session.refresh();
  expect(session.signedOut).toBe(true);

  await session.pair("Phone", {});
  expect(upload.status).toBe("paused");
  void upload.start();
  await vi.waitFor(() => expect(upload.status).toBe("sending"));
  expect(upload.transfer?.id).toBe("of-2");
  expect(begun).toBe(2);
  upload.pause();
});

test("an upload that waits for the connection goes on when connected again", async () => {
  const { session, upload } = await sending();
  upload.pause();
  reachable = false;
  void upload.start();
  await vi.waitFor(() => expect(upload.status).toBe("waiting"));
  reachable = true;
  connected = false;
  await session.refresh();
  expect(upload.status).toBe("paused");

  await session.pair("Phone", {});
  await vi.waitFor(() => expect(upload.status).toBe("sending"));
  expect(upload.transfer?.id).toBe("of-2");
  upload.pause();
});

test("who stops something is not told that it is gone, however long the computer takes", async () => {
  const film = { id: "t1", sender: "omar", complete: false };
  let transfers = [film];
  let answer = (_: Response) => {};
  vi.stubGlobal("fetch", (_: string, { method }: RequestInit) =>
    method === "DELETE"
      ? new Promise<Response>((resolve) => {
          answer = resolve;
        })
      : Promise.resolve(json({ me: {}, devices: [{ id: "omar", name: "Omar" }], transfers })),
  );
  const session = new Session();
  await session.refresh();
  const removing = session.removeReceived("t1");
  transfers = [];
  await session.refresh();
  expect(session.gone).toEqual([]);
  answer(new Response(null, { status: 204 }));
  await removing;
  expect(session.gone).toEqual([]);

  // It was still there, and later it is the sender who stops it.
  transfers = [film];
  await session.refresh();
  const failing = session.removeReceived("t1");
  answer(new Response("{}", { status: 500 }));
  await expect(failing).rejects.toThrow();
  transfers = [];
  await session.refresh();
  expect(session.gone).toHaveLength(1);
});

test("a transfer that was replaced is gone at once, and is back when the computer still has it", async () => {
  const old = { id: "old", sender: "me", complete: false };
  let answer = (_: Response) => {};
  let answerState = (_: Response) => {};
  let isStateHeld = false;
  const list = () => json({ me: { id: "me" }, devices: [], transfers: [old] });
  vi.stubGlobal("fetch", (path: string, { method }: RequestInit) => {
    if (method === "DELETE") return new Promise<Response>((resolve) => (answer = resolve));
    if (path !== "/api/state") {
      return Promise.resolve(json({ transfer: { id: "new" }, missing: [[0, [0]]] }));
    }
    if (!isStateHeld) return Promise.resolve(list());
    return new Promise<Response>((resolve) => (answerState = resolve));
  });
  const session = new Session();
  await session.refresh();
  const listed = () => session.state?.transfers.map(({ id }) => id);
  expect(listed()).toEqual(["old"]);
  isStateHeld = true;
  const refreshing = session.refresh();
  session.send({ kind: "computer" }, files(), "old");
  await vi.waitFor(() => expect(session.uploads[0]?.transfer?.id).toBe("new"));
  expect(listed()).toEqual([]);
  // The computer wrote this list before it heard of the end.
  answerState(list());
  await refreshing;
  expect(listed()).toEqual([]);

  answer(new Response("{}", { status: 500 }));
  isStateHeld = false;
  await vi.waitFor(async () => {
    await session.refresh();
    expect(listed()).toEqual(["old"]);
  });
  session.uploads[0]?.pause();
});

test("what was removed is gone from the list, also when the computer stops right after it", async () => {
  let transfers = [{ id: "t1" }, { id: "t2" }];
  vi.stubGlobal("fetch", async (_: string, { method }: RequestInit) => {
    if (method === "DELETE") {
      reachable = false;
      return new Response(null, { status: 204 });
    }
    if (!reachable) throw new TypeError("gone");
    return json({ me: {}, devices: [], transfers });
  });
  const session = new Session();
  await session.refresh();
  transfers = [];
  await session.removeReceived("t1");
  expect(session.reachable).toBe(false);
  expect(session.state?.transfers.map(({ id }) => id)).toEqual(["t2"]);
});
