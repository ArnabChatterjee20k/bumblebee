import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Session } from "./session";
import { stoppedText } from "./stopped";

const json = (value: unknown) => new Response(JSON.stringify(value));
const files = () => [{ path: "a", file: new File([new Uint8Array(10)], "a") }];

/** Every pairing gives a new device, which knows nothing of the transfers of the one before. */
let device = 0;
let begun = 0;
let reachable = true;
let connected = true;
let transfers: unknown[] = [];

beforeEach(() => {
  device = 1;
  begun = 0;
  reachable = true;
  connected = true;
  transfers = [];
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
    if (path === "/api/state")
      return json({ me: { id: "me" }, devices: [{ id: "omar", name: "Omar" }], transfers });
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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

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

test("calls something stopped only when the page was connected all the time", async () => {
  vi.useFakeTimers();
  const goneAfter = async (meanwhile: (session: Session) => unknown, kind = "device") => {
    const session = new Session();
    transfers = [{ id: "t1", sender: "omar", complete: false, recipient: { kind } }];
    await session.refresh();
    transfers = [];
    await meanwhile(session);
    await session.refresh();
    const [stopped] = session.stopped;
    return stopped && stoppedText(stopped, "office-pc", "/home/ana/Bumblebee");
  };
  const pass = (ms: number) => () => vi.setSystemTime(Date.now() + ms);
  const missedOne = async (session: Session) => {
    reachable = false;
    await session.refresh();
    reachable = true;
  };
  expect(await goneAfter(pass(1500))).toMatch(/^Stopped before all of it arrived/);
  // A tab in the background asks less often, and a sleeping device not at all.
  for (const meanwhile of [missedOne, pass(5000), pass(600_000)]) {
    expect(await goneAfter(meanwhile)).toMatch(
      /^No longer in the list.* ask Omar to send it again/,
    );
    expect(await goneAfter(meanwhile, "computer")).toMatch(
      /^No longer in the list.* look for it in \/home\/ana\/Bumblebee/,
    );
  }
});
