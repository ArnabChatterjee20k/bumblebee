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
