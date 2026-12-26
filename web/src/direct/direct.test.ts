import { IDBFactory } from "fake-indexeddb";
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { CHUNK_SIZE } from "../chunk";
import { CheckNumber } from "./check-number";
import { DirectMode } from "./direct";
import type { DirectTransfer } from "./index";
import { Introducer, type Introducing } from "./introducer";
import { withAddress } from "./lane";
import { randomId } from "./random";
import { StorageError, Store } from "./store";
import {
  FakeChannel,
  FakeDocument,
  FakeFolder,
  FakePeerConnection,
  FakeServer,
  pause,
} from "./testing";

// Only a hang should fail a test, never a slow machine.
vi.setConfig({ testTimeout: 60_000 });

let server: FakeServer;
let downloads: { content: Blob; name: string }[];
let started: DirectMode[];
let databases = 0;

beforeEach(() => {
  server = new FakeServer();
  downloads = [];
  started = [];
  FakePeerConnection.reachable = true;
  FakePeerConnection.losesAll = false;
  FakeChannel.lie = null;
  FakeChannel.controlSent = [];
  vi.stubGlobal("WebSocket", server.socketClass);
  vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
  vi.stubGlobal("location", { protocol: "http:", host: "bee", origin: "http://bee" });
  vi.stubGlobal("document", new FakeDocument());
  const kept = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
    clear: () => kept.clear(),
  });
  vi.stubGlobal("addEventListener", () => {});
  vi.stubGlobal("removeEventListener", () => {});
});

afterEach(() => {
  FakePeerConnection.startsToFail = 0;
  for (const device of started) device.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const eventually = (check: () => void | Promise<void>) =>
  vi.waitFor(check, { timeout: 50_000, interval: 2 });

function start(
  name: string,
  store = new Store(`direct${++databases}`),
  introduce?: ConstructorParameters<typeof DirectMode>[3],
) {
  const save = (content: Blob, name: string) => {
    downloads.push({ content, name });
    return () => {};
  };
  const device = new DirectMode(name, store, save, introduce);
  device.start();
  started.push(device);
  const first = (): DirectTransfer => {
    const [transfer] = device.state.transfers;
    if (!transfer) throw new Error("no transfer");
    return transfer;
  };
  return { device, store, first, is: (status: string) => expect(first().status).toBe(status) };
}

async function twoDevices() {
  const phone = start("Phone");
  const tablet = start("Tablet");
  await eventually(() => expect(phone.device.state.peers[0]?.name).toBe("Tablet"));
  const tabletId = () => phone.device.state.peers[0]?.id ?? "";
  return { phone, tablet, tabletId };
}

/** With one more that was there before. */
async function threeDevices() {
  const phone = start("Phone");
  const tablet = start("Tablet");
  await eventually(() => expect(phone.device.state.peers).toHaveLength(2));
  return { phone, tablet };
}

const file = (path: string, size: number) => ({
  path,
  file: new File([new Uint8Array(size).fill(7)], path, { lastModified: 1 }),
});

test("devices see each other and send a file", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const seen: string[] = [];
  phone.device.subscribe(() => seen.push(phone.device.state.transfers[0]?.status ?? ""));
  await phone.device.send(tabletId(), [file("a.txt", 10)]);
  await eventually(() => tablet.is("waiting"));
  expect(tablet.first()).toMatchObject({ direction: "receive", peer: { name: "Phone" }, size: 10 });
  expect(tablet.first().checkNumber).toMatch(/^\d{6}$/);
  expect(phone.first().checkNumber).toBe(tablet.first().checkNumber);
  await tablet.device.accept(tablet.first().id);
  await eventually(() => phone.is("done"));
  await eventually(() => tablet.is("done"));
  expect(downloads).toMatchObject([{ name: "a.txt", content: { size: 10 } }]);
  expect(new Set(seen)).toEqual(new Set(["connecting", "waiting", "active", "done"]));
  await tablet.device.dismiss(tablet.first().id);
  expect(tablet.device.state.transfers).toEqual([]);
});

test("the same files sent twice at once are offered once", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const send = () => phone.device.send(tabletId(), [file("a.txt", 10)]);
  await Promise.all([send(), send()]);
  expect(phone.device.state.transfers).toHaveLength(1);
  await eventually(() => tablet.is("waiting"));
  expect(tablet.device.state.transfers).toHaveLength(1);
});

test("starting twice does not make a second peer that never answers", async () => {
  const { phone, tablet } = await twoDevices();
  tablet.device.stop();
  tablet.device.start();
  tablet.device.stop();
  tablet.device.start();
  await eventually(() => expect(tablet.device.state.online).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(phone.device.state.peers).toHaveLength(1);
  expect(server.sockets.size).toBe(2);
});

test("a lost connection comes back by itself, also under new peer ids", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  await phone.device.send(tabletId(), [file("big", 4 * CHUNK_SIZE)]);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
  for (const socket of [...server.sockets]) socket.close();
  for (const connection of FakePeerConnection.all) connection.cut();
  await eventually(() => phone.is("done"));
  await eventually(() => tablet.is("done"));
  expect(downloads).toMatchObject([{ content: { size: 4 * CHUNK_SIZE } }]);
  expect(phone.device.state.transfers).toHaveLength(1);
  expect(tablet.device.state.transfers).toHaveLength(1);
  expect(phone.first().peer.id).toBe(tabletId());
});

/** A browser that asks for the camera. The person answers later, or never. */
function stubCamera() {
  const track = { stop: vi.fn() };
  let allow = () => {};
  const answer = new Promise((resolve) => {
    allow = () => resolve({ getTracks: () => [track] });
  });
  const getUserMedia = vi.fn(() => answer);
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia },
    permissions: { query: async () => ({ state: "prompt" }) },
  });
  return { getUserMedia, track, allow: () => allow() };
}

test("nobody is asked for the camera when a running transfer connects again", async () => {
  const { getUserMedia } = stubCamera();
  const { phone, tablet, tabletId } = await twoDevices();
  await phone.device.send(tabletId(), [file("big", 4 * CHUNK_SIZE)]);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
  FakePeerConnection.startsToFail = 1;
  for (const connection of FakePeerConnection.all) connection.cut();
  await eventually(() => phone.is("done"));
  expect(FakePeerConnection.startsToFail).toBe(0);
  expect(getUserMedia).not.toHaveBeenCalled();
});

test("it goes on trying while the question for the camera is open", async () => {
  const { getUserMedia, track, allow } = stubCamera();
  const { phone, tablet, tabletId } = await twoDevices();
  FakePeerConnection.startsToFail = 5; // more than it tries without a question
  await phone.device.send(tabletId(), [file("a", 5)]);
  await eventually(() => tablet.is("waiting"));
  expect(getUserMedia).toHaveBeenCalledOnce();
  allow(); // too late, so it must not stay on
  await eventually(() => expect(track.stop).toHaveBeenCalled());
});

test("the row stops asking for the camera once it is allowed, and Cancel turns it off", async () => {
  FakePeerConnection.reachable = false;
  const { track, allow } = stubCamera();
  const { phone, tabletId } = await twoDevices();
  FakePeerConnection.startsToFail = 1;
  await phone.device.send(tabletId(), [file("a", 5)]);
  await eventually(() => expect(phone.first().message).toMatch(/Allow the camera/));
  allow();
  await eventually(() => expect(phone.first().message).toBeNull());
  phone.is("connecting");
  expect(track.stop).not.toHaveBeenCalled();
  await phone.device.cancel(phone.first().id);
  expect(track.stop).toHaveBeenCalled();
});

async function reloadWhileSending(
  meanwhile: (receiver: ReturnType<typeof start>) => void | Promise<void> = () => {},
) {
  const devices = await twoDevices();
  const { phone, tablet, tabletId } = devices;
  const files = [file("big", 4 * CHUNK_SIZE)];
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
  phone.device.stop();
  await eventually(() => tablet.is("reconnecting"));
  await meanwhile(tablet);
  const reloaded = start("Phone", phone.store);
  const receiverId = () => reloaded.device.state.peers.find(({ name }) => name === "Tablet")?.id;
  await eventually(() => expect(receiverId()).toBeDefined());
  await reloaded.device.send(receiverId() ?? "", files);
  return { ...devices, reloaded };
}

test("after the sender reloads its page, the receiver need not accept again", async () => {
  const { tablet, reloaded } = await reloadWhileSending();
  await eventually(() => reloaded.is("done"));
  await eventually(() => tablet.is("done"));
  expect(downloads).toMatchObject([{ content: { size: 4 * CHUNK_SIZE } }]);
});

/** Nothing that arrives is stored until the returned function is called. */
function holdBack(store: Store): () => void {
  let storeOn = () => {};
  const held = new Promise<void>((resolve) => {
    storeOn = resolve;
  });
  const putChunks = store.putChunks.bind(store);
  store.putChunks = async (...args) => {
    await held;
    await putChunks(...args);
  };
  return storeOn;
}

/** Sends as this device, which is no secret to anyone who was sent something by it. */
async function pretendToBe(
  phone: ReturnType<typeof start>,
  store = new Store(`direct${++databases}`),
) {
  await store.setSetting("device", await phone.store.setting("device"));
  const stranger = start("Stranger", store);
  await eventually(() => expect(stranger.device.state.peers).toHaveLength(2));
  const tabletId = () =>
    stranger.device.state.peers.find(({ name }) => name === "Tablet")?.id ?? "";
  return { stranger, tabletId };
}

/** A page that may store only this much. Some browsers say so, others only refuse to store more. */
function limitStorage({ store }: { store: Store }, quota: number, told: "told" | "untold") {
  const usage = async () => (await store.storedFiles()).reduce((sum, { bytes }) => sum + bytes, 0);
  const putChunks = store.putChunks.bind(store);
  store.putChunks = async (id, chunks) => {
    const more = chunks.reduce((sum, { data }) => sum + data.length, 0);
    if ((await usage()) + more > quota) throw new DOMException("", "QuotaExceededError");
    await putChunks(id, chunks);
  };
  const estimate = async () => ({ quota: told === "told" ? quota : 1e12, usage: await usage() });
  vi.stubGlobal("navigator", { storage: { estimate } });
}

const heldBy = async ({ store }: { store: Store }) =>
  (await store.storedFiles()).reduce((sum, { bytes }) => sum + bytes, 0);

const folderOf = (count: number) =>
  Array.from({ length: count }, (_, i) => file(`trip/${i}`, CHUNK_SIZE));

async function sendSmall({ phone, tablet, tabletId }: Awaited<ReturnType<typeof twoDevices>>) {
  await phone.device.send(tabletId(), [file("small", 100)]);
  await eventually(() => expect(tablet.first().label).toBe("small"));
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
}

test("a folder that doesn't fit is refused before anyone accepts, and files still arrive", async () => {
  const devices = await twoDevices();
  const { phone, tablet, tabletId } = devices;
  limitStorage(tablet, 2.5 * CHUNK_SIZE, "told");
  await sendSmall(devices);
  await eventually(() => phone.is("done"));

  await phone.device.send(tabletId(), folderOf(4));
  await eventually(() => phone.is("failed"));
  // Nobody accepted, so the other device doesn't hear how much there is.
  expect(phone.first().message).toMatch(/^Tablet doesn’t have enough space for this/);
  const heard = FakeChannel.controlSent.filter((text) => text.includes('"full"'));
  expect(heard).toEqual(['{"type":"cancel","reason":"full"}']);
  await eventually(() => tablet.is("failed"));
  // 4 and 2.5 pieces of 8 MiB
  expect(tablet.first().message).toMatch(/33.6 MB.*this page store only 20.9 MB/);

  await sendSmall(devices);
  await eventually(() => phone.is("done"));
  expect(downloads.map(({ name }) => name)).toEqual(["small", "small"]);
});

test("offers that are refused for lack of space count as tries", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  limitStorage(tablet, 10, "told");
  for (let i = 0; i < 5; i++) {
    await phone.device.send(tabletId(), [file(`big${i}`, 1000)]);
    await eventually(() => phone.is("failed"));
  }
  await eventually(() => expect(tablet.device.state.warning).not.toBe(null));
});

test("the 10 GiB that Chrome tells every page are no limit", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const estimate = async () => ({ quota: 5 + 10 * 2 ** 30, usage: 5 });
  vi.stubGlobal("navigator", { storage: { estimate } });
  const film = file("film", 1);
  Object.defineProperty(film.file, "size", { value: 12e9 });
  await phone.device.send(tabletId(), [film]);
  await eventually(() => tablet.is("waiting"));
  await pause(50);
  tablet.is("waiting");
  expect(tablet.first().lacksSpace).toBe(false);
});

test("declining keeps the notes about files that are in a folder already", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  await phone.device.send(tabletId(), [file("a", 5)]);
  await eventually(() => tablet.is("waiting"));
  const forget = vi.spyOn(tablet.store, "forget");
  tablet.device.decline(tablet.first().id);
  await eventually(() => phone.is("declined"));
  await pause(50);
  expect(forget).not.toHaveBeenCalled();
});

test("what arrived of a folder that doesn't fit can be deleted, and files arrive again", async () => {
  const devices = await twoDevices();
  const { phone, tablet, tabletId } = devices;
  limitStorage(tablet, 2 * CHUNK_SIZE + 150, "untold");
  await sendSmall(devices);
  await eventually(() => phone.is("done"));

  await phone.device.send(tabletId(), folderOf(4));
  await eventually(() => expect(tablet.first().label).toBe("trip"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => tablet.is("failed"));
  expect(tablet.first().message).toMatch(/33.6 MB.*this page store only 16.7 MB/);
  await eventually(() => phone.is("failed"));
  expect(phone.first().message).toMatch(/33.6 MB.*Tablet.*only 16.7 MB/);
  await eventually(() => expect(tablet.first().held).toBe(2 * CHUNK_SIZE));
  const { id } = tablet.first();

  await sendSmall(devices);
  await eventually(() => tablet.is("failed"));
  expect(tablet.first().lacksSpace).toBe(true);

  await tablet.device.dismiss(id);
  await sendSmall(devices);
  await eventually(() => phone.is("done"));
});

test("space is judged again after something was deleted while an offer waits", async () => {
  vi.stubGlobal("showDirectoryPicker", () => {});
  const { phone, tablet, tabletId } = await twoDevices();
  limitStorage(tablet, 4 * CHUNK_SIZE, "told");
  await phone.device.send(tabletId(), folderOf(3));
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => phone.is("done"));
  const { id } = tablet.first();
  await phone.device.send(tabletId(), [...folderOf(1), file("b", CHUNK_SIZE)]);
  await eventually(() => expect(tablet.first().lacksSpace).toBe(true));
  tablet.is("waiting");
  await tablet.device.dismiss(id);
  await eventually(() => expect(tablet.first().lacksSpace).toBe(false));
  expect(tablet.first().message).toBe(null);
});

test("a folder that was chosen takes what the page itself has no space for", async () => {
  vi.stubGlobal("showDirectoryPicker", () => {});
  const { phone, tablet, tabletId } = await twoDevices();
  limitStorage(tablet, 2.5 * CHUNK_SIZE, "told");
  await phone.device.send(tabletId(), folderOf(4));
  await eventually(() => expect(tablet.first().lacksSpace).toBe(true));
  tablet.is("waiting");
  phone.is("waiting");
  tablet.device.decline(tablet.first().id);
});

test.each(["cancel", "decline"] as const)(
  "%s by the receiver gives back the space at once",
  async (way) => {
    const { phone, tablet, tabletId } = await twoDevices();
    const files = [file("big", 4 * CHUNK_SIZE)];
    await phone.device.send(tabletId(), files);
    await eventually(() => tablet.is("waiting"));
    await tablet.device.accept(tablet.first().id);
    await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
    if (way === "decline") {
      phone.device.cancel(phone.first().id);
      await eventually(() => tablet.is("cancelled"));
      // It can go on later, so this is for the person to delete.
      await eventually(() => expect(tablet.first().held).toBeGreaterThan(0));
      await phone.device.send(tabletId(), files);
      await eventually(() => tablet.is("waiting"));
      expect(await heldBy(tablet)).toBeGreaterThan(0);
    }
    tablet.device[way](tablet.first().id);
    await eventually(async () => expect(await heldBy(tablet)).toBe(0));
    expect(await tablet.store.transfers()).toEqual([]);
    await eventually(() => expect(tablet.first().held).toBe(0));
  },
);

test("another device with the same id and files leaves a running transfer alone", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const files = [file("big", 4 * CHUNK_SIZE)];
  const storeOn = holdBack(tablet.store);
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => phone.is("active"));
  const { stranger, tabletId: sameTablet } = await pretendToBe(phone);
  await stranger.device.send(sameTablet(), files);
  await eventually(() => expect(tablet.device.state.transfers).toHaveLength(2));
  tablet.is("waiting");
  phone.is("active");
  tablet.device.decline(tablet.first().id);
  storeOn();
  await eventually(() => phone.is("done"));
  expect(downloads).toHaveLength(1);
});

/** The sender lost what it had noted, so after a reload it can only start from the beginning. */
async function startAgain(name = "Phone") {
  const { phone, tablet, tabletId } = await twoDevices();
  const files = [file("big", 4 * CHUNK_SIZE)];
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
  phone.device.stop();
  await eventually(() => tablet.is("reconnecting"));
  const reloaded = start(name);
  await eventually(() => expect(reloaded.device.state.peers[0]?.name).toBe("Tablet"));
  await reloaded.device.send(reloaded.device.state.peers[0]?.id ?? "", files);
  await eventually(() => tablet.is("waiting"));
  const old = () => tablet.device.state.transfers[1];
  expect(old()?.status).toBe("reconnecting"); // until the person wants the new one
  return { reloaded, tablet, old };
}

test("an earlier try goes on waiting, but knows that the same files have arrived", async () => {
  const { reloaded, tablet, old } = await startAgain();
  await tablet.device.accept(tablet.first().id);
  expect(old()?.arrivedFrom).toBeNull();
  await eventually(() => reloaded.is("done"));
  await eventually(() => tablet.is("done"));
  const arrivedFrom = { id: tablet.first().peer.id, name: "Phone" };
  expect(old()).toMatchObject({ status: "reconnecting", arrivedFrom });
  await tablet.device.dismiss(tablet.first().id);
  expect(tablet.first()).toMatchObject({ status: "reconnecting", arrivedFrom });
});

test("files that are sent again on purpose are needed, though they arrived before", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const files = [file("big", 4 * CHUNK_SIZE)];
  const send = async () => {
    await phone.device.send(tabletId(), files);
    await eventually(() => tablet.is("waiting"));
    await tablet.device.accept(tablet.first().id);
  };
  await send();
  await eventually(() => tablet.is("done"));
  await send();
  await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
  phone.device.stop();
  await eventually(() => tablet.is("reconnecting"));
  expect(tablet.device.state.transfers).toHaveLength(2);
  expect(tablet.first().arrivedFrom).toBeNull();
});

test("the same files from a device of another name say nothing about an earlier try", async () => {
  const { reloaded, tablet, old } = await startAgain("Laptop");
  await tablet.device.accept(tablet.first().id);
  await eventually(() => reloaded.is("done"));
  await eventually(() => tablet.is("done"));
  expect(old()).toMatchObject({ status: "reconnecting", arrivedFrom: null });
});

test("an earlier try still goes on by itself after the same files came from its namesake", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const files = [file("big", 4 * CHUNK_SIZE)];
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
  let isAway = true;
  const { lookForLost } = phone.device as unknown as { lookForLost: () => void };
  Object.assign(phone.device, { lookForLost: () => isAway || lookForLost.call(phone.device) });
  for (const connection of FakePeerConnection.all) connection.cut();
  await eventually(() => tablet.is("reconnecting"));

  const other = start("Phone");
  const sameTablet = () => other.device.state.peers.find(({ name }) => name === "Tablet")?.id;
  await eventually(() => expect(sameTablet()).toBeDefined());
  await other.device.send(sameTablet() ?? "", files);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => other.is("done"));
  await eventually(() => tablet.is("done"));
  expect(tablet.device.state.transfers[1]?.status).toBe("reconnecting");
  isAway = false;
  await eventually(() => phone.is("done"));
  expect(downloads).toHaveLength(2);
});

test("a second tab of the sender takes over, and the first one stops", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const files = [file("big", 4 * CHUNK_SIZE)];
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  const storeOn = holdBack(tablet.store);
  const { stranger: secondTab, tabletId: sameTablet } = await pretendToBe(phone, phone.store);
  await tablet.device.accept(tablet.first().id);
  await eventually(() => phone.is("active"));
  await secondTab.device.send(sameTablet(), files);
  await eventually(() => phone.is("cancelled"));
  storeOn();
  await eventually(() => secondTab.is("done"));
  expect(tablet.device.state.transfers).toHaveLength(1);
});

test("what another device sent never counts for the real one", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  await phone.store.setSetting("device", "a".repeat(32));
  const { stranger, tabletId: sameTablet } = await pretendToBe(phone);
  const content = (byte: number) => ({
    path: "big",
    file: new File([new Uint8Array(4 * CHUNK_SIZE).fill(byte)], "big", { lastModified: 1 }),
  });
  await stranger.device.send(sameTablet(), [content(1)]);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
  tablet.device.cancel(tablet.first().id);

  await phone.device.send(tabletId(), [content(2)]);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => phone.is("done"));
  const bytes = new Uint8Array((await downloads.at(-1)?.content.arrayBuffer()) ?? []);
  expect(bytes.length).toBe(4 * CHUNK_SIZE);
  expect(bytes.every((byte) => byte === 2)).toBe(true);
});

test("sending again after cancelling goes on from what is there", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const files = [file("big", 4 * CHUNK_SIZE)];
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
  phone.device.cancel(phone.first().id);
  await eventually(() => tablet.is("cancelled"));
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
  expect(tablet.device.state.transfers).toHaveLength(1);
});

test.each([false, true])(
  "the receiver hears of a cancel without a connection, removed from the list: %s",
  async (removed) => {
    const { phone, tablet, tabletId } = await twoDevices();
    const storeOn = holdBack(tablet.store);
    await phone.device.send(tabletId(), [file("big", 4 * CHUNK_SIZE)]);
    await eventually(() => tablet.is("waiting"));
    await tablet.device.accept(tablet.first().id);
    await eventually(() => phone.is("active"));
    for (const connection of FakePeerConnection.all) connection.cut();
    await eventually(() => phone.is("reconnecting"));
    const { id } = phone.first();
    phone.device.cancel(id);
    phone.is("cancelled");
    if (removed) await phone.device.dismiss(id);
    storeOn();
    await eventually(() => tablet.is("cancelled"));
    if (!removed) phone.is("cancelled");
  },
);

test("the receiver hears of a cancel that was made before anyone noticed the loss", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const storeOn = holdBack(tablet.store);
  await phone.device.send(tabletId(), [file("big", 4 * CHUNK_SIZE)]);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => phone.is("active"));
  FakePeerConnection.losesAll = true;
  phone.device.cancel(phone.first().id);
  await pause(20);
  FakePeerConnection.losesAll = false;
  for (const connection of FakePeerConnection.all) connection.cut();
  storeOn();
  await eventually(() => tablet.is("cancelled"));
  phone.is("cancelled");
});

test("sending again after a cancel without a connection goes on by itself", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const files = [file("big", 4 * CHUNK_SIZE)];
  const storeOn = holdBack(tablet.store);
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => phone.is("active"));
  for (const connection of FakePeerConnection.all) connection.cut();
  await eventually(() => phone.is("reconnecting"));
  const { id } = phone.first();
  phone.device.cancel(id);
  await phone.device.dismiss(id);
  const seen = new Set<string>();
  tablet.device.subscribe(() => seen.add(tablet.first().status));
  await phone.device.send(tabletId(), files);
  storeOn();
  await eventually(() => phone.is("done"));
  expect(seen).not.toContain("cancelled");
});

test("what the receiver cancelled while the sender reloaded is asked again", async () => {
  const { tablet, reloaded } = await reloadWhileSending(({ device, first }) =>
    device.cancel(first().id),
  );
  await eventually(() => tablet.is("waiting"));
  reloaded.is("waiting");
});

test("after the receiver reloads its page, the sender finds it and it asks again", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  await phone.device.send(tabletId(), [file("big", 4 * CHUNK_SIZE)]);
  await eventually(() => tablet.is("waiting"));
  const number = phone.first().checkNumber;
  expect(number).toMatch(/^\d{6}$/);
  await tablet.device.accept(tablet.first().id);
  await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
  tablet.device.stop();
  await eventually(() => phone.is("reconnecting"));
  const reloaded = start("Tablet", tablet.store);
  await eventually(() => reloaded.is("waiting"));
  await eventually(() => expect(reloaded.first().transferred).toBeGreaterThan(0));
  // The proof of the secret also proves that the first number still holds.
  expect(phone.first().checkNumber).toBe(number);
  expect(reloaded.first()).toMatchObject({ checkNumber: number, numberMissing: false });
  await reloaded.device.accept(reloaded.first().id);
  await eventually(() => phone.is("done"));
  await eventually(() => reloaded.is("done"));
});

test("a device that says it was the receiver and then stays silent lets the real one in", async () => {
  const silent = start("Silent");
  await eventually(() => expect(silent.device.state.online).toBe(true));
  const { phone, tablet } = await threeDevices();
  let tag = "";
  const keep = phone.store.keepSendingKey.bind(phone.store);
  phone.store.keepSendingKey = (transfer, key) => {
    tag = key.tag;
    return keep(transfer, key);
  };
  silent.store.transfers = async () => {
    const secret = "0".repeat(32);
    return [{ id: "", reconnect: { tag, secret }, owner: "", updated: 0, downloaded: false }];
  };
  Object.assign(silent.device, { provenTransfer: () => new Promise(() => {}) });

  const id = phone.device.state.peers.find(({ name }) => name === "Tablet")?.id ?? "";
  await phone.device.send(id, [file("big", 4 * CHUNK_SIZE)]);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  phone.device.stop();
  phone.device.start();
  let waited = 0;
  while (phone.first().status !== "done" && waited < 120_000) {
    await vi.advanceTimersByTimeAsync(100);
    for (let i = 0; i < 20; i++) await pause(0);
    waited += 100;
  }
  phone.is("done");
  expect(waited).toBeGreaterThan(10_000); // the silent one had its turn
  expect(waited).toBeLessThan(20_000);
});

test("the sender hears a no from a receiver that reloaded its page", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  await phone.device.send(tabletId(), [file("big", 4 * CHUNK_SIZE)]);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
  tablet.device.stop();
  await eventually(() => phone.is("reconnecting"));
  const reloaded = start("Tablet", tablet.store);
  await eventually(() => reloaded.is("waiting"));
  reloaded.device.decline(reloaded.first().id);
  await eventually(() => phone.is("declined"));
});

test("choosing the same files again replaces the row", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  await phone.device.send(tabletId(), [file("a", 5)]);
  await eventually(() => tablet.is("waiting"));
  await phone.device.send(tabletId(), [file("a", 5)]);
  await eventually(() => phone.is("waiting"));
  await eventually(() => tablet.is("waiting"));
  expect(phone.device.state.transfers).toHaveLength(1);
  expect(tablet.device.state.transfers).toHaveLength(1);
});

test("the same files to another device of the same name leave the interrupted ones alone", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const files = [file("big", 4 * CHUNK_SIZE)];
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
  tablet.device.stop();
  await eventually(() => phone.is("reconnecting"));
  const other = start("Tablet");
  await eventually(() => expect(phone.device.state.peers).toHaveLength(1));
  await phone.device.send(tabletId(), files);
  await eventually(() => other.is("waiting"));
  expect(phone.device.state.transfers.map(({ status }) => status)).toEqual([
    "waiting",
    "reconnecting",
  ]);
  other.device.stop();

  const back = start("Tablet", tablet.store);
  await eventually(() => back.is("waiting"));
  await back.device.accept(back.first().id);
  await eventually(() => expect(phone.device.state.transfers[1]?.status).toBe("done"));
});

test("the same files to the same device continue the interrupted row, also under a new id", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const files = [file("big", 4 * CHUNK_SIZE)];
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
  tablet.device.stop();
  await eventually(() => phone.is("reconnecting"));
  start("Tablet", tablet.store);
  await eventually(() => expect(phone.device.state.peers).toHaveLength(1));
  await phone.device.send(tabletId(), files);
  await eventually(() => expect(phone.device.state.transfers).toHaveLength(1));
});

test("the same files to the same device continue the interrupted row, also when it just came back by itself", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const files = [file("big", 4 * CHUNK_SIZE)];
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
  tablet.device.stop();
  await eventually(() => phone.is("reconnecting"));
  // Nobody hears that it is back before the second row is there.
  const twoRows = () => expect(phone.device.state.transfers).toHaveLength(2);
  const readTransfers = tablet.store.transfers.bind(tablet.store);
  vi.spyOn(tablet.store, "transfers").mockImplementation(async () => {
    if (phone.device.state.peers.length > 0) await eventually(twoRows);
    return readTransfers();
  });
  start("Tablet", tablet.store);
  await eventually(() => expect(phone.device.state.peers).toHaveLength(1));
  const readKeys = phone.store.sendingKeys.bind(phone.store);
  vi.spyOn(phone.store, "sendingKeys").mockImplementationOnce(async (transfer) => {
    await eventually(() => expect(phone.device.state.transfers[1]?.status).toBe("waiting"));
    return readKeys(transfer);
  });
  await phone.device.send(tabletId(), files);
  await eventually(() => expect(phone.device.state.transfers).toHaveLength(1));
});

test("of the same files sent twice in a row, the second try stays", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const files = [file("big", 4 * CHUNK_SIZE)];
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  const readKeys = phone.store.sendingKeys.bind(phone.store);
  let answerFirst = () => {};
  const held = new Promise<void>((resolve) => {
    answerFirst = resolve;
  });
  vi.spyOn(phone.store, "sendingKeys").mockImplementationOnce(async (transfer) => {
    await held;
    return readKeys(transfer);
  });
  await phone.device.send(tabletId(), files);
  await phone.device.send(tabletId(), files);
  const second = phone.first().id;
  await eventually(() => phone.is("waiting"));
  answerFirst();
  await pause(300);
  expect(phone.device.state.transfers).toMatchObject([{ id: second, status: "waiting" }]);
});

/** What Chrome 153 does when the disk is full: it closes the database and deletes what is in it. */
async function wipe(opened: IDBOpenDBRequest[], name: string) {
  const databases = opened.map(({ result }) => result).filter((one) => one.name === name);
  for (const database of databases) database.close();
  const deleted = new Promise((resolve) => {
    indexedDB.deleteDatabase(name).onsuccess = resolve;
  });
  // While it deletes, it refuses to open the database.
  vi.mocked(indexedDB.open).mockImplementationOnce(() => {
    const request = {} as IDBOpenDBRequest;
    queueMicrotask(() => request.onerror?.(new Event("error")));
    return request;
  });
  for (const database of databases) database.onclose?.(new Event("close"));
  await deleted;
}

/** A device with a PIN, connected with a code, whose browser then deletes everything. */
async function deviceThatLostAll() {
  const open = vi.spyOn(indexedDB, "open");
  const phone = start("Phone");
  const name = `direct${databases}`;
  const tablet = start("Tablet");
  await eventually(() => expect(phone.device.state.peers).toHaveLength(1));
  await phone.device.setReceivePin("2468");
  await tablet.device.useCode((await phone.device.createCode()).code);
  await eventually(async () => expect((await phone.store.rooms())[0]?.used).toBe(true));
  expect(phone.device.state.lost).toBeNull();
  await wipe(
    open.mock.results.map(({ value }) => value),
    name,
  );
  return { phone, tablet };
}

test("says what is gone when the browser deleted everything, until the person has read it", async () => {
  const { phone } = await deviceThatLostAll();
  await eventually(() => expect(phone.device.state.lost).toMatch(/PIN.*connected with a code/));
  expect(phone.device.state.lost).not.toContain("2468");
  await eventually(() => expect(phone.device.state.peers[0]?.paired).toBe(false));
  phone.device.stop();

  const reloaded = start("Phone", phone.store);
  await eventually(() => expect(reloaded.device.state.lost).toMatch(/PIN.*connected with a code/));
  reloaded.device.confirmLost();
  expect(reloaded.device.state.lost).toBeNull();
  reloaded.device.stop();

  const later = start("Phone", phone.store);
  await eventually(() => expect(later.device.state.online).toBe(true));
  expect(later.device.state.lost).toBeNull();
});

test("what is set up again is not called gone any more", async () => {
  const { phone, tablet } = await deviceThatLostAll();
  await eventually(() => expect(phone.device.state.lost).toMatch(/PIN/));
  await phone.device.setReceivePin("1357");
  expect(phone.device.state.lost).not.toMatch(/PIN/);
  expect(phone.device.state.lost).toMatch(/connected with a code/);
  await tablet.device.useCode((await phone.device.createCode()).code);
  await eventually(() => expect(phone.device.state.lost).toBeNull());
});

test("what is gone is told, and what is left still works, while nothing can be written", async () => {
  const { phone, tablet } = await twoDevices();
  await phone.device.setReceivePin("2468");
  await tablet.device.useCode((await phone.device.createCode()).code);
  await eventually(async () => expect((await phone.store.rooms())[0]?.used).toBe(true));
  phone.device.stop();
  await phone.store.setSetting("pin", null);
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
    throw new DOMException("Failed to write blobs (IOError)", "DataError");
  });
  const reloaded = start("Phone", phone.store);
  await eventually(() => expect(reloaded.device.state.lost).toMatch(/PIN/));
  await eventually(() => expect(reloaded.device.state.peers[0]?.paired).toBe(true));
});

/** As with a disk that has no byte free after the browser deleted the database. */
const openNothing = (error = "QuotaExceededError") =>
  vi.spyOn(indexedDB, "open").mockImplementation(() => {
    const request = {
      error: new DOMException("Encountered full disk while opening backing store", error),
    } as unknown as IDBOpenDBRequest;
    queueMicrotask(() => request.onerror?.(new Event("error")));
    return request;
  });

test("says at once that nothing can be read, takes no files meanwhile, and recovers", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  await tablet.device.setReceivePin("2468");
  await phone.device.send(tabletId(), [file("a", 5)]);
  await eventually(() => phone.is("pinNeeded"));
  tablet.device.stop();

  const disk = openNothing();
  const reloaded = start("Tablet", new Store(tablet.store.name));
  await eventually(() => expect(reloaded.device.state.warning).toMatch(/can’t read/));
  await eventually(() => expect(phone.device.state.peers[0]?.name).toBe("Tablet"));
  await phone.device.send(tabletId(), [file("b", 5)]);
  await eventually(() => phone.is("failed"));
  expect(phone.first().message).toMatch(/Tablet can’t store/);
  expect(reloaded.device.state.transfers).toEqual([]);

  disk.mockRestore();
  await eventually(() => expect(reloaded.device.state.warning).toBeNull());
  expect(reloaded.device.state.lost).toBeNull();
  await phone.device.send(tabletId(), [file("b", 5)]);
  await eventually(() => phone.is("pinNeeded"));
});

test.each([
  ["nothing more can be stored", ["setSetting", "keepSendingKey"]],
  ["only the key can't be stored", ["keepSendingKey"]],
  ["nothing can be read either", ["setSetting", "keepSendingKey", "setting", "sendingKeys"]],
] as const)(
  "files are sent when %s, and the page knows that it forgets them",
  async (_, broken) => {
    const { phone, tablet, tabletId } = await twoDevices();
    const failing = broken.map((name) =>
      vi.spyOn(phone.store, name).mockRejectedValue(new StorageError()),
    );
    const offer = async (name: string) => {
      await phone.device.send(tabletId(), [file(name, 5)]);
      await eventually(() => tablet.is("waiting"));
      await eventually(() => phone.is("waiting"));
      await tablet.device.accept(tablet.first().id);
      await eventually(() => phone.is("done"));
    };
    await offer("a");
    expect(phone.first().isForgotten).toBe(true);
    for (const one of failing) one.mockRestore();
    await offer("b");
    expect(phone.first()).toMatchObject({ label: "b", isForgotten: false });
    expect(await phone.store.setting("device")).toMatch(/^[0-9a-f]{32}$/);
  },
);

/** What arrives is named after the id of the sender, so its key is of no use with another id. */
describe("the same files start from the beginning, not never, when", () => {
  const files = [file("big", 4 * CHUNK_SIZE)];
  type Devices = Awaited<ReturnType<typeof twoDevices>>;

  async function sendPart({ phone, tablet, tabletId }: Devices) {
    await phone.device.send(tabletId(), files);
    await eventually(() => tablet.is("waiting"));
    await tablet.device.accept(tablet.first().id);
    await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
  }

  async function reload({ phone, tablet }: Devices): Promise<Devices> {
    phone.device.stop();
    await eventually(() => tablet.is("reconnecting"));
    const reloaded = start("Phone", phone.store);
    const receiverId = () => reloaded.device.state.peers[0]?.id ?? "";
    await eventually(() => expect(reloaded.device.state.peers[0]?.name).toBe("Tablet"));
    return { phone: reloaded, tablet, tabletId: receiverId };
  }

  async function sendAll({ phone, tablet, tabletId }: Devices) {
    await phone.device.send(tabletId(), files);
    await eventually(() => tablet.is("waiting"));
    await tablet.device.accept(tablet.first().id);
    await eventually(() => phone.is("done"));
    await eventually(() => tablet.is("done"));
  }

  function failOnce({ store }: Devices["phone"], method: "setting" | "setSetting") {
    const real = store[method].bind(store) as (...args: unknown[]) => Promise<never>;
    let failed = false;
    vi.spyOn(store, method).mockImplementation((...args: unknown[]) => {
      if (failed || args[0] !== "device") return real(...args);
      failed = true;
      return Promise.reject(new StorageError());
    });
  }

  test("the id could not be kept once, before a reload", async () => {
    const devices = await twoDevices();
    failOnce(devices.phone, "setSetting");
    await sendPart(devices);
    expect(devices.phone.first().isForgotten).toBe(true);
    await sendAll(await reload(devices));
  });

  test("the stored id could not be read once", async () => {
    const devices = await twoDevices();
    await devices.phone.store.setSetting("device", "a".repeat(32));
    failOnce(devices.phone, "setting");
    await sendPart(devices);
    await devices.phone.device.cancel(devices.phone.first().id);
    await sendAll(devices);
  });

  test("the stored id can't be read after a reload, but the key from before can", async () => {
    const devices = await twoDevices();
    await sendPart(devices);
    expect(devices.phone.first().isForgotten).toBe(false);
    const reloaded = await reload(devices);
    failOnce(reloaded.phone, "setting");
    await sendAll(reloaded);
    expect(reloaded.phone.first().isForgotten).toBe(true);
  });
});

test("reads again without a reload when only new frames are let in", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  tablet.device.stop();
  let isFull = true;
  const real = indexedDB;
  const frames: { indexedDB: IDBFactory }[] = [];
  Object.assign(document, {
    body: { append: () => {} },
    createElement: () => {
      // One that was made while the disk was full stays cut off too.
      const contentWindow = { indexedDB: isFull ? indexedDB : real };
      frames.push(contentWindow);
      return { contentWindow, remove: () => {} };
    },
  });
  vi.stubGlobal("indexedDB", new IDBFactory());
  openNothing("UnknownError");

  const cutOff = start("Tablet", new Store(tablet.store.name));
  await eventually(() => expect(cutOff.device.state.warning).toMatch(/can’t read/));
  isFull = false;
  document.dispatchEvent(new Event("visibilitychange")); // the person comes back to the page
  await vi.waitFor(() => expect(cutOff.device.state.warning).toBeNull(), 900);
  await eventually(() => expect(phone.device.state.peers[0]?.name).toBe("Tablet"));
  await phone.device.send(tabletId(), [file("a", 5)]);
  await eventually(() => cutOff.is("waiting"));
  await cutOff.device.accept(cutOff.first().id);
  await eventually(() => phone.is("done"));
  expect(frames.at(-1)?.indexedDB).toBe(real);
});

test("says what is gone when only the cookie is left", async () => {
  const { phone } = await deviceThatLostAll();
  await eventually(() => expect(phone.device.state.lost).toMatch(/PIN.*connected with a code/));
  phone.device.stop();
  // Chrome 153 starts with an empty one when the disk has no byte free.
  localStorage.clear();
  const restarted = start("Phone", new Store(phone.store.name));
  await eventually(() => expect(restarted.device.state.lost).toMatch(/PIN.*connected with a code/));
  restarted.device.confirmLost();
  restarted.device.stop();
  const later = start("Phone", new Store(phone.store.name));
  await eventually(() => expect(later.device.state.online).toBe(true));
  expect(later.device.state.lost).toBeNull();
});

test("a PIN set on http is not called gone when the same port has https", async () => {
  const phone = start("Phone");
  await eventually(() => expect(phone.device.state.online).toBe(true));
  await phone.device.setReceivePin("2468");
  phone.device.stop();

  // Its own database and localStorage, but the same cookies.
  localStorage.clear();
  vi.stubGlobal("location", { protocol: "https:", host: "bee", origin: "https://bee" });
  vi.stubGlobal("indexedDB", new IDBFactory());
  const onHttps = start("Phone", new Store(phone.store.name));
  await eventually(() => expect(onHttps.device.state.online).toBe(true));
  expect(onHttps.device.state.lost).toBeNull();
});

test("a PIN or a connection that can't be stored is refused in plain words", async () => {
  const { phone } = await twoDevices();
  phone.device.stop();
  openNothing();
  const full = start("Phone", new Store(phone.store.name));
  const plain = /could not be saved.*disk.*full/;
  await expect(full.device.setReceivePin("2468")).rejects.toThrow(plain);
  await expect(full.device.useLink("a".repeat(32))).rejects.toThrow(plain);
});

test("what the person removed is not called gone", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  await phone.device.setReceivePin("2468");
  await phone.device.setReceivePin(null);
  await tablet.device.useCode((await phone.device.createCode()).code);
  await eventually(async () => expect((await phone.store.rooms())[0]?.used).toBe(true));
  await phone.device.unpair(tabletId());
  phone.device.stop();
  const reloaded = start("Phone", phone.store);
  await eventually(() => expect(reloaded.device.state.online).toBe(true));
  expect(reloaded.device.state.lost).toBeNull();
});

test("after the browser deleted everything, the same files can be sent again", async () => {
  const open = vi.spyOn(indexedDB, "open");
  const { phone, tablet, tabletId } = await twoDevices();
  const files = [file("a", 5)];
  const folder = new FakeFolder();
  folder.writeError = new DOMException("", "QuotaExceededError");
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id, folder.handle);
  await eventually(() => phone.is("failed"));
  await wipe(
    open.mock.results.map(({ value }) => value),
    `direct${databases}`,
  );
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => phone.is("done"));
});

test("a receiver that can't use its storage says so", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  vi.spyOn(tablet.store, "transfers").mockRejectedValue(new StorageError());
  await phone.device.send(tabletId(), [file("a", 5)]);
  await eventually(() => phone.is("waiting"));
  await eventually(() => tablet.is("waiting"));
  tablet.device.decline(tablet.first().id);
  vi.spyOn(tablet.store, "setting").mockRejectedValue(new StorageError());
  await phone.device.send(tabletId(), [file("b", 5)]);
  await eventually(() => phone.is("failed"));
  expect(phone.first().message).toMatch(/Tablet can’t store/);
});

test("sending again while the first copy is still being saved loses nothing", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const folder = new FakeFolder();
  let finishSaving = () => {};
  const saving = new Promise<void>((resolve) => {
    finishSaving = resolve;
  });
  const markSaved = tablet.store.markSaved.bind(tablet.store);
  tablet.store.markSaved = async (...args) => {
    await saving;
    await markSaved(...args);
  };
  const files = [file("a", 5), file("b", 6)];
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id, folder.handle);
  await eventually(() => tablet.is("saving"));

  await phone.device.send(tabletId(), files);
  await eventually(() => phone.is("waiting"));
  // The worst moment: after the second copy has looked at what is stored.
  const putTransfer = tablet.store.putTransfer.bind(tablet.store);
  tablet.store.putTransfer = async (record) => {
    finishSaving();
    await pause(20);
    await putTransfer(record);
  };
  setTimeout(finishSaving, 200);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => tablet.is("done"));
  const wholeZip = 2 * (30 + 1 + 46 + 1) + 22 + 11; // headers, names, end and the 11 bytes
  expect(downloads[0]?.content.size).toBe(wholeZip);
});

test("sending twice more while the first try is being saved leaves one row that can be accepted", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const folder = new FakeFolder();
  let saveOn = () => {};
  const held = new Promise<void>((resolve) => {
    saveOn = resolve;
  });
  const { store } = tablet;
  const markSaved = store.markSaved.bind(store);
  store.markSaved = async (...args) => {
    await held;
    await markSaved(...args);
  };
  const files = [file("a", 5), file("b", 6)];
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id, folder.handle);
  await eventually(() => tablet.is("saving"));

  for (let again = 0; again < 2; again++) {
    await phone.device.send(tabletId(), files);
    await eventually(() => phone.is("waiting"));
    await pause(20); // for the offer to arrive
  }
  saveOn();
  await eventually(() => tablet.is("waiting"));
  expect(tablet.device.state.transfers).toHaveLength(1);
  await tablet.device.accept(tablet.first().id, folder.handle);
  await eventually(() => phone.is("done"));
  tablet.is("done");
});

test("a new try while files are being saved is still known after both pages reload", async () => {
  const first = await twoDevices();
  const { tablet } = first;
  let { phone } = first;
  tablet.store.markSaved = () => new Promise(() => {}); // the page closes before it is done
  const send = async () => {
    await eventually(() => expect(phone.device.state.peers[0]?.name).toBe("Tablet"));
    const id = phone.device.state.peers[0]?.id ?? "";
    await phone.device.send(id, [file("a", 5), file("b", 6)]);
  };
  await send();
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id, new FakeFolder().handle);
  await eventually(() => tablet.is("saving"));
  phone.device.stop();
  phone = start("Phone", phone.store);
  await send();
  await eventually(() => phone.is("active"));

  tablet.device.stop();
  await eventually(() => phone.is("reconnecting"));
  const reloaded = start("Tablet", tablet.store);
  await eventually(() => reloaded.is("waiting"));
  await eventually(() => expect(reloaded.first().transferred).toBe(11));
});

/** Two of three pieces have arrived. */
async function stuckInTheMiddle() {
  const { phone, tablet, tabletId } = await twoDevices();
  const files = [file("film", 3 * CHUNK_SIZE)];
  const putChunks = tablet.store.putChunks.bind(tablet.store);
  let left = 2;
  tablet.store.putChunks = async (id, chunks) => {
    const some = chunks.slice(0, left);
    left -= some.length;
    await putChunks(id, some);
    if (left === 0) await new Promise(() => {});
  };
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  const { id } = tablet.first();
  await tablet.device.accept(id);
  await eventually(async () => {
    expect((await tablet.store.arrived(id)).chunks.get(0)?.size).toBe(2);
  });
  return { phone, tablet, files };
}

async function reloadedInTheMiddle() {
  const { phone, tablet, files } = await stuckInTheMiddle();
  tablet.device.stop();
  phone.device.stop(); // or it would come back by itself
  return { phone, reloaded: start("Tablet", new Store(tablet.store.name)), files };
}

test("what arrived before a reload is shown, and goes on when it is sent again", async () => {
  const { phone, reloaded, files } = await reloadedInTheMiddle();
  await eventually(() => expect(reloaded.device.state.stored).toHaveLength(1));
  expect(reloaded.device.state.stored[0]).toMatchObject({
    ...{ label: "film", from: "Phone", files: 1, size: 3 * CHUNK_SIZE },
    ...{ arrived: 2 * CHUNK_SIZE, bytes: 2 * CHUNK_SIZE, downloaded: false },
  });
  const again = start("Phone", phone.store);
  await eventually(() => expect(again.device.state.peers[0]?.name).toBe("Tablet"));
  await again.device.send(again.device.state.peers[0]?.id ?? "", files);
  await eventually(() => reloaded.is("waiting"));
  expect(reloaded.device.state.stored).toEqual([]); // one row for one transfer
  await eventually(() => expect(reloaded.first().transferred).toBe(2 * CHUNK_SIZE));
});

test("what arrived before a reload can be deleted", async () => {
  const { reloaded } = await reloadedInTheMiddle();
  await eventually(() => expect(reloaded.device.state.stored).toHaveLength(1));
  const id = reloaded.device.state.stored[0]?.id ?? "";
  // Chrome lets reading wait after deleting many files.
  const reading = vi.spyOn(reloaded.store, "storedFiles").mockReturnValue(new Promise(() => {}));
  await reloaded.device.deleteStored(id);
  expect(reloaded.device.state.stored).toEqual([]);
  reading.mockRestore();
  expect(await reloaded.store.transfers()).toEqual([]);
  expect((await reloaded.store.arrived(id)).chunks.size).toBe(0);
});

test("what another tab took over is not deleted", async () => {
  const { reloaded } = await reloadedInTheMiddle();
  await eventually(() => expect(reloaded.device.state.stored).toHaveLength(1));
  const [record] = await reloaded.store.transfers();
  if (!record) throw new Error("Nothing is stored.");
  await reloaded.store.putTransfer({ ...record, owner: "another tab" });
  await reloaded.device.deleteStored(record.id);
  expect((await reloaded.store.arrived(record.id)).chunks.get(0)?.size).toBe(2);
});

test("the copy of a finished download is shown after a reload", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  await phone.device.send(tabletId(), [file("a", 5)]);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => tablet.is("done"));
  const reloaded = start("Tablet", new Store(tablet.store.name));
  await eventually(() => expect(reloaded.device.state.stored).toHaveLength(1));
  expect(reloaded.device.state.stored[0]).toMatchObject({ label: "a", bytes: 5, downloaded: true });
});

test("what another tab still receives is not shown as left over", async () => {
  const { tablet } = await stuckInTheMiddle();
  const reconnect = { tag: "1".repeat(32), secret: "2".repeat(32) };
  const old = { id: "old", owner: "a closed tab", updated: Date.now(), downloaded: false };
  const store = new Store(tablet.store.name);
  await store.putTransfer({ ...old, reconnect }); // as an earlier version stored it
  await store.putChunks("old", [{ file: 0, chunk: 0, data: new Uint8Array(7) }]);
  const other = start("Tablet", store);
  await eventually(() => expect(other.device.state.stored).toHaveLength(1));
  expect(other.device.state.stored[0]).toMatchObject({ id: "old", files: 1, size: 7, bytes: 7 });
});

test("removing a declined offer also removes what an earlier try stored", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const big = [file("big", 3 * CHUNK_SIZE)];
  await phone.device.send(tabletId(), big);
  await eventually(() => tablet.is("waiting"));
  const { id } = tablet.first();
  const piece = { file: 0, chunk: 0, data: new Uint8Array(CHUNK_SIZE) };
  const reconnect = { tag: "1".repeat(32), secret: "2".repeat(32) };
  await phone.store.keepSendingKey(id.split("-")[1] ?? "", reconnect);
  tablet.device.decline(id);
  await eventually(() => phone.is("declined"));
  await tablet.store.putTransfer({
    id,
    reconnect,
    owner: "an earlier try",
    updated: Date.now(),
    downloaded: false,
  });
  await tablet.store.putChunks(id, [piece]);

  await phone.device.send(tabletId(), big);
  await eventually(() => tablet.is("waiting"));
  expect(tablet.first().id).toBe(id);
  tablet.device.decline(id);
  await tablet.device.dismiss(id);
  expect((await tablet.store.arrived(id)).chunks.size).toBe(0);
  expect(await tablet.store.transfers()).toEqual([]);
});

test("removing a declined offer leaves alone what another tab is receiving", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const files = [file("big", 3 * CHUNK_SIZE)];
  let storeOn = () => {};
  const held = new Promise<void>((resolve) => {
    storeOn = resolve;
  });
  const { store } = tablet;
  const putChunks = store.putChunks.bind(store);
  let stored = 0;
  store.putChunks = async (...args) => {
    if (stored++ > 0) await held;
    await putChunks(...args);
  };
  await phone.device.send(tabletId(), files);
  await eventually(() => tablet.is("waiting"));
  const { id } = tablet.first();
  await tablet.device.accept(id);
  await eventually(async () => expect((await store.arrived(id)).chunks.size).toBe(1));

  const secondTab = start("Second tab", store);
  const inSecondTab = () =>
    phone.device.state.peers.find(({ name }) => name === "Second tab")?.id ?? "";
  await eventually(() => expect(inSecondTab()).not.toBe(""));
  await phone.device.send(inSecondTab(), files);
  await eventually(() => secondTab.is("waiting"));
  secondTab.device.decline(id);
  await secondTab.device.dismiss(id);

  storeOn();
  await eventually(() => tablet.is("done"));
  expect(downloads[0]?.content.size).toBe(3 * CHUNK_SIZE);
});

test("a PIN guards the receiver, with five tries across connections", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  await tablet.device.setReceivePin("2468");
  expect(await tablet.device.getReceivePin()).toBe("2468");
  await phone.device.send(tabletId(), [file("a", 5)]);
  await eventually(() => phone.is("pinNeeded"));
  expect(phone.first().message).toBeNull();
  expect(tablet.device.state.transfers).toEqual([]);
  phone.device.submitPin(phone.first().id, "0000");
  await eventually(() => expect(phone.first().message).toMatch(/not right/));
  phone.device.submitPin(phone.first().id, "2468");
  await eventually(() => tablet.is("waiting"));

  for (let i = 0; i < 4; i++) {
    await phone.device.send(tabletId(), [file(`b${i}`, 5)]);
    await eventually(() => phone.is("pinNeeded"));
    phone.device.submitPin(phone.first().id, "0000");
    await eventually(() => phone.is(i < 3 ? "pinNeeded" : "declined"));
  }
  await phone.device.send(tabletId(), [file("c", 5)]);
  await eventually(() => phone.is("declined"));
  await tablet.device.setReceivePin(null);
  await phone.device.send(tabletId(), [file("d", 5)]);
  await eventually(() => phone.is("waiting"));
});

test("PINs tried side by side count together", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  await tablet.device.setReceivePin("2468");
  for (let i = 0; i < 7; i++) await phone.device.send(tabletId(), [file(`a${i}`, 5)]);
  const { transfers } = phone.device.state;
  const statuses = () => phone.device.state.transfers.map(({ status }) => status);
  await eventually(() => expect(statuses()).toEqual(transfers.map(() => "pinNeeded")));
  transfers.forEach(({ id }, i) => {
    phone.device.submitPin(id, i < 6 ? "0000" : "2468");
  });
  await eventually(() => expect(statuses().slice(5)).toEqual(["declined", "declined"]));
  expect(tablet.device.state.transfers).toEqual([]);
});

/** As Chrome gives a file whose date nobody knows. */
function undated(path: string, size: number, byte: number) {
  const one = new File([new Uint8Array(size).fill(byte)], path);
  Object.defineProperty(one, "lastModified", { get: () => Date.now() });
  return { path, file: one };
}

test("files without a date are never mixed with others of the same name and size", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const album = (byte: number) => [
    undated("Goa/a.db", 1000, byte),
    undated("Goa/b.db", 6 * CHUNK_SIZE, byte),
  ];
  await phone.device.send(tabletId(), album(1));
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(1000));
  phone.device.cancel(phone.first().id);
  await eventually(() => tablet.is("cancelled"));
  await pause(20);
  await phone.device.send(tabletId(), album(2));
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => phone.is("done"));
  const zip = new Uint8Array((await downloads[0]?.content.arrayBuffer()) ?? new ArrayBuffer(0));
  const long = (byte: number) => Buffer.from(zip).includes(Buffer.alloc(900, byte));
  expect([downloads.length, long(1), long(2)]).toEqual([1, false, true]);
});

test.each<[string, string, (text: string) => string]>([
  ["a path that is not allowed", "Goa/../a", (text) => text],
  ["a list that doesn't fit its hash", "a", (text) => text.replace('"modified":1', '"modified":2')],
])("both people hear of an offer with %s", async (_, path, change) => {
  const { phone, tablet, tabletId } = await twoDevices();
  const send = FakeChannel.prototype.send;
  vi.spyOn(FakeChannel.prototype, "send").mockImplementation(function (this: FakeChannel, data) {
    send.call(this, typeof data === "string" ? change(data) : data);
  });
  await phone.device.send(tabletId(), [file(path, 5)]);
  await eventually(() => phone.is("failed"));
  expect(phone.first().message).toMatch(/^Tablet can’t take these files.*as a zip/);
  await eventually(() => expect(tablet.device.state.refusedFrom).toBe("Phone"));
  tablet.device.confirmRefused();
  // It can't come up again and again.
  await phone.device.send(tabletId(), [file(`${path}2`, 5)]);
  await eventually(() => expect(phone.device.state.transfers).toHaveLength(2));
  await eventually(() => phone.is("failed"));
  expect(tablet.device.state.refusedFrom).toBe(null);
  expect(tablet.device.state.transfers).toEqual([]);
  vi.mocked(FakeChannel.prototype.send).mockRestore();

  await phone.device.send(tabletId(), [file("b", 5)]);
  await eventually(() => tablet.is("waiting"));
});

test("offers that vanish unanswered are noticed, and soon no more are taken", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  // Someone in between sees the number first and hangs up when it doesn't suit.
  const finish = vi.spyOn(CheckNumber.prototype, "finish").mockImplementation(() => {
    throw new Error("does not suit");
  });
  const vanish = async (count: number) => {
    for (let i = 0; i < count; i++) {
      await phone.device.send(tabletId(), [file(randomId(), 5)]); // known files take a second
      await eventually(() => phone.is("failed"));
    }
  };
  await vanish(4);
  expect(tablet.device.state.warning).toBe(null);
  await vanish(1);
  await eventually(() => expect(tablet.device.state.warning).toMatch(/get between your devices/));
  await vanish(15);
  expect(tablet.device.state.warning).toMatch(/takes no new files directly/);
  finish.mockRestore();
  const other = start("Laptop");
  await eventually(() => expect(other.device.state.peers).toHaveLength(2));
  const id = other.device.state.peers.find(({ name }) => name === "Tablet")?.id ?? "";
  await other.device.send(id, [file("b", 5)]);
  await eventually(() => other.is("failed"));
  expect(other.first().message).toMatch(/Tablet takes no new files/);
  expect(tablet.device.state.transfers).toEqual([]);
});

test("offers that wait for an answer count for the limit, but are no reason to warn", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const laptop = start("Laptop");
  await eventually(() => expect(laptop.device.state.peers).toHaveLength(2));
  const waiting = (count: number) =>
    eventually(() => expect(tablet.device.state.transfers).toHaveLength(count));
  for (let i = 0; i < 19; i++) await phone.device.send(tabletId(), [file(`a${i}`, 5)]);
  await waiting(19);
  expect(tablet.device.state.warning).toBe(null);
  await laptop.device.send(tabletId(), [file("b", 5)]);
  await waiting(20);
  expect(tablet.device.state.warning).toMatch(/takes no new files directly/);
  await laptop.device.send(tabletId(), [file("c", 5)]);
  await eventually(() => laptop.is("failed"));
  expect(laptop.first().message).toMatch(/Tablet takes no new files/);

  tablet.device.decline(tablet.first().id);
  expect(tablet.device.state.warning).toBe(null);
  await laptop.device.send(tabletId(), [file("c", 5)]);
  await eventually(() => expect(tablet.first()).toMatchObject({ label: "c", status: "waiting" }));
});

test("an accepted transfer goes on after a reload, however many offers others make", async () => {
  const { tablet, reloaded } = await reloadWhileSending(async (tablet) => {
    const laptop = start("Laptop");
    const tabletId = () =>
      laptop.device.state.peers.find(({ name }) => name === "Tablet")?.id ?? "";
    await eventually(() => expect(tabletId()).not.toBe(""));
    for (let i = 0; i < 20; i++) await laptop.device.send(tabletId(), [file(`a${i}`, 5)]);
    await eventually(() => expect(tablet.device.state.warning).toMatch(/takes no new files/));
  });
  await eventually(() => reloaded.is("done"));
  expect(tablet.device.state.transfers.at(-1)?.status).toBe("done");
});

test("new tries at accepted files do not give numbers without end", async () => {
  const first = await twoDevices();
  const { tablet } = first;
  let { phone } = first;
  holdBack(tablet.store);
  const send = async () => {
    await eventually(() => expect(phone.device.state.peers[0]?.name).toBe("Tablet"));
    await phone.device.send(phone.device.state.peers[0]?.id ?? "", [file("a", 5)]);
  };
  await send();
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => phone.is("active"));
  let tries = 0;
  while (phone.first().status !== "failed" && tries < 25) {
    phone.device.stop(); // the page is reloaded
    phone = start("Phone", phone.store);
    await send();
    await eventually(() => expect(phone.first().checkNumber ?? phone.first().message).toBeTruthy());
    tries++;
  }
  expect(tries).toBe(21);
  expect(phone.first().message).toMatch(/Tablet takes no new files/);
  expect(tablet.device.state.warning).toBe(null);
  expect(["active", "reconnecting"]).toContain(tablet.first().status);
});

test("offers with a number that are taken back count too, answered ones do not", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const offer = async (name: string) => {
    await phone.device.send(tabletId(), [file(name, 5)]);
    await eventually(() => {
      tablet.is("waiting");
      expect(tablet.first().label).toBe(name);
    });
  };
  for (let i = 0; i < 6; i++) {
    await offer(`declined${i}`);
    tablet.device.decline(tablet.first().id);
  }
  expect(tablet.device.state.warning).toBe(null);
  for (let i = 0; i < 5; i++) {
    await offer(`cancelled${i}`);
    phone.device.cancel(phone.first().id);
    await eventually(() => tablet.is("cancelled"));
  }
  await eventually(() => expect(tablet.device.state.warning).not.toBe(null));
});

test("a code says who used it, also when that device is known under another name", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const first = await phone.device.createCode();
  await tablet.device.useCode(first.code);
  await eventually(() => expect(first.usedBy()[0]?.name).toBe("Tablet"));
  tablet.device.setName("Renamed");
  await eventually(() => expect(first.usedBy()[0]?.name).toBe("Renamed"));

  const second = await phone.device.createCode();
  await eventually(() => expect(phone.device.state.peers[0]?.paired).toBe(true));
  expect(second.usedBy()).toEqual([]);
  await tablet.device.useCode(second.code);
  await eventually(() => expect(second.usedBy()[0]?.id).toBe(tabletId()));
});

test("other tabs of this browser never count as users of a code", async () => {
  const { phone, tablet } = await twoDevices();
  const { code, link, usedBy } = await phone.device.createCode();
  start("Phone", phone.store);
  const others = () => phone.device.state.peers.filter(({ paired }) => paired);
  await eventually(() => expect(others()).toHaveLength(1));
  expect(usedBy()).toEqual([]);

  const laptop = start("Laptop");
  await tablet.device.useCode(code);
  await laptop.device.useLink(link.split("#pair=")[1] ?? "");
  await eventually(() => expect(others()).toHaveLength(3));
  expect(
    usedBy()
      .map(({ name }) => name)
      .sort(),
  ).toEqual(["Laptop", "Tablet"]);
});

test("a code pairs two devices until one forgets the other", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  expect(phone.device.state.peers[0]?.paired).toBe(false);
  await expect(tablet.device.useCode("111111")).rejects.toThrow("Wrong code.");
  const { code, link } = await phone.device.createCode();
  expect(link).toBe("http://bee/#pair=the-room-of-code-482913");
  await tablet.device.useCode(`${code.slice(0, 3)} ${code.slice(3)}`);
  await eventually(() => expect(phone.device.state.peers[0]?.paired).toBe(true));
  await eventually(async () => expect((await phone.store.rooms())[0]?.used).toBe(true));
  await phone.device.unpair(tabletId());
  await eventually(() => expect(phone.device.state.peers[0]?.paired).toBe(false));
  expect(await phone.store.rooms()).toEqual([]);
  await expect(phone.device.useLink("too short")).rejects.toThrow(/link/);
});

test("devices that cannot reach each other", async () => {
  FakePeerConnection.reachable = false;
  const { phone, tablet, tabletId } = await twoDevices();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await phone.device.send(tabletId(), [file("a", 5)]);
  for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(7300);
  phone.is("failed");
  expect(phone.first()).toMatchObject({ unsent: "unreached" });
  expect(phone.first().message).toMatch(/use a computer running bumblebee/);
  expect(tablet.device.state.transfers).toEqual([]);
});

/** A phone that knows of the tablet as without a server. `lose` is what happens when it leaves. */
async function connectedByHand() {
  const answers = { after: 0 };
  let introducer: Introducing | undefined;
  let lose = () => {};
  const phone = start("Phone", undefined, (handlers) => {
    const made = new Introducer(handlers);
    lose = () => {
      made.peers = [];
      handlers.onChange();
    };
    introducer = Object.assign(made, {
      isThere: async () => {
        const patience = 5000;
        await new Promise((resolve) => setTimeout(resolve, Math.min(answers.after, patience)));
        if (answers.after > patience) lose();
        return made.peers.length > 0;
      },
    });
    return introducer;
  });
  const tablet = start("Tablet");
  await eventually(() => expect(phone.device.state.peers[0]?.name).toBe("Tablet"));
  return { phone, tablet, answers, lose: () => lose(), id: phone.device.state.peers[0]?.id ?? "" };
}

test("a page that is busy for 4 seconds while connecting is not given up", async () => {
  const { phone, tablet, answers, id } = await connectedByHand();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  FakePeerConnection.reachable = false;
  await phone.device.send(id, [file("a", 5)]);
  await vi.advanceTimersByTimeAsync(100);
  answers.after = 4000;
  await vi.advanceTimersByTimeAsync(6000);
  answers.after = 0;
  FakePeerConnection.reachable = true;
  for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(1000);
  await eventually(() => tablet.is("waiting"));
});

test("a page that is slow to answer is waited for, with words", async () => {
  const { phone, tablet, answers, id } = await connectedByHand();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  answers.after = 4000;
  await phone.device.send(id, [file("a", 5)]);
  await vi.advanceTimersByTimeAsync(1000);
  expect(phone.first()).toMatchObject({ status: "connecting", message: null });
  await vi.advanceTimersByTimeAsync(1000);
  expect(phone.first().message).toMatch("Waiting for Tablet to answer");
  await vi.advanceTimersByTimeAsync(2000);
  expect(phone.first().message).toBeNull();
  await eventually(() => tablet.is("waiting"));
});

test("a page that stops while connecting is given up before the try is over", async () => {
  const { phone, answers, id } = await connectedByHand();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  FakePeerConnection.reachable = false;
  await phone.device.send(id, [file("a", 5)]);
  await vi.advanceTimersByTimeAsync(100);
  answers.after = Number.POSITIVE_INFINITY;
  await vi.advanceTimersByTimeAsync(6700);
  expect(phone.first()).toMatchObject({ status: "failed", unsent: "silent" });
});

test.each([false, true])(
  "no more tries for a device that left, cancelled: %s",
  async (isCancelled) => {
    const { phone, tablet, lose, id } = await connectedByHand();
    // An earlier transfer to it still runs.
    await phone.device.send(id, [file("big", 4 * CHUNK_SIZE)]);
    await eventually(() => tablet.is("waiting"));
    FakePeerConnection.losesAll = true;
    await tablet.device.accept(tablet.first().id);
    FakePeerConnection.losesAll = false;
    await eventually(() => phone.is("active"));
    FakePeerConnection.losesAll = true;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    FakePeerConnection.reachable = false;
    await phone.device.send(id, [file("a", 5)]);
    await vi.advanceTimersByTimeAsync(100);
    const second = () => phone.device.state.transfers.find(({ label }) => label === "a");
    expect(second()?.status).toBe("connecting");
    if (isCancelled) await phone.device.cancel(second()?.id ?? "");
    lose();
    await vi.advanceTimersByTimeAsync(1000);
    const tries = FakePeerConnection.all.length;
    if (!isCancelled) expect(second()).toMatchObject({ status: "failed", unsent: "silent" });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(FakePeerConnection.all).toHaveLength(tries);
  },
);

test.each([1, 2, 3])("the offer still arrives when %i signals get lost", async (lost) => {
  const { phone, tablet, tabletId } = await twoDevices();
  server.signalsToLose = lost;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await phone.device.send(tabletId(), [file("a", 5)]);
  while (tablet.device.state.transfers.length === 0) await vi.advanceTimersByTimeAsync(1000);
  tablet.is("waiting");
  phone.is("waiting");
});

/** The phone sends just when the tablet loses the server, and nothing sent to it arrives. */
async function sendWhileTabletReconnects(paired: boolean, twin?: "stays" | "reconnects") {
  const { phone, tablet, tabletId } = await twoDevices();
  const chosen = tabletId();
  start("Phone", phone.store); // a second tab must not get in the way
  const devices = [tablet];
  if (twin) devices.push(start("Tablet"));
  if (paired) {
    const { link } = await phone.device.createCode();
    for (const { device } of devices) await device.useLink(link.split("#pair=")[1] ?? "");
  }
  await eventually(() => {
    const tablets = phone.device.state.peers.filter(({ name }) => name === "Tablet");
    expect(tablets).toHaveLength(devices.length);
    for (const peer of tablets) expect(peer.paired).toBe(paired);
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  server.signalsToLose = 1000;
  await phone.device.send(chosen, [file("a", 5)]);
  const socketOf = (id: string) => [...server.sockets].find((socket) => socket.id === id);
  const twinId = phone.device.state.peers.find(
    ({ id, name }) => name === "Tablet" && id !== chosen,
  )?.id;
  if (twinId && twin === "stays") tablet.device.stop();
  else socketOf(chosen)?.close();
  if (twinId && twin === "reconnects") socketOf(twinId)?.close();
  server.signalsToLose = 0;
  for (let i = 0; i < 24; i++) await vi.advanceTimersByTimeAsync(1000);
  expect(phone.device.state.peers.map(({ id }) => id)).not.toContain(chosen);
  return { phone, devices };
}

test("a connected device that reconnects while it is sent to is found again", async () => {
  const { phone, devices } = await sendWhileTabletReconnects(true);
  phone.is("waiting");
  devices[0]?.is("waiting");
});

test.each([
  [false, undefined],
  [false, "stays"],
  [false, "reconnects"],
  [true, "stays"],
  [true, "reconnects"],
] as const)(
  "nothing is offered when it could be another device: connected by code %s, one of the same name %s",
  async (paired, twin) => {
    const { phone, devices } = await sendWhileTabletReconnects(paired, twin);
    phone.is("failed");
    expect(phone.first().message).toMatch(/Choose it again/);
    for (const { device } of devices) expect(device.state.transfers).toEqual([]);
  },
);

test.each([
  ["for the first time", false],
  ["once more", true],
])(
  "files sent %s are not offered to another device when the chosen one leaves at once",
  async (_, sentBefore) => {
    const { phone, tablet, tabletId } = await twoDevices();
    const chosen = tabletId();
    const twin = start("Tablet");
    const { link } = await phone.device.createCode();
    for (const { device } of [tablet, twin]) await device.useLink(link.split("#pair=")[1] ?? "");
    await eventually(() => {
      expect(phone.device.state.peers.filter(({ paired }) => paired)).toHaveLength(2);
    });
    const files = [file("big", 4 * CHUNK_SIZE)];
    if (sentBefore) {
      await phone.device.send(chosen, files);
      await eventually(() => tablet.is("waiting"));
      await tablet.device.accept(tablet.first().id);
      await eventually(() => expect(tablet.first().transferred).toBeGreaterThan(0));
      phone.device.cancel(phone.first().id);
      await eventually(() => phone.is("cancelled"));
    }

    const sending = phone.device.send(chosen, files);
    tablet.device.stop();
    await sending;
    await eventually(() => expect(phone.first().status).toMatch(/failed|waiting/));
    phone.is("failed");
    expect(phone.first().message).toMatch(/Choose it again/);
    expect(twin.device.state.transfers).toEqual([]);
  },
);

test("a browser that cannot start a connection gets another chance, then plain words", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  FakePeerConnection.startsToFail = 2;
  await phone.device.send(tabletId(), [file("a", 5)]);
  await eventually(() => tablet.is("waiting"));
  // All of them, because devices of earlier tests may still be trying too.
  FakePeerConnection.startsToFail = Number.POSITIVE_INFINITY;
  await phone.device.send(tabletId(), [file("b", 5)]);
  await eventually(() => phone.is("failed"));
  expect(phone.first().message).toMatch(/could not start a direct connection/);
});

test("little is on its way at once, so that the browser does not drop packets", async () => {
  FakeChannel.mostUnconfirmed = 0;
  await sendBig();
  expect(FakeChannel.mostUnconfirmed).toBeLessThanOrEqual((512 + 64) * 1024);
});

test.each(["1e18", "-1", "NaN"])("a confirmation of %s ends the connection", async (lie) => {
  const { phone, tablet, tabletId } = await twoDevices();
  await phone.device.send(tabletId(), [file("big", 2.5 * CHUNK_SIZE)]);
  await eventually(() => tablet.is("waiting"));
  const seen = new Set<string>();
  phone.device.subscribe(() => seen.add(phone.first().status));
  FakeChannel.lie = lie;
  await tablet.device.accept(tablet.first().id);
  await eventually(() => expect(seen).toContain("reconnecting"));
  FakeChannel.lie = null;
  await eventually(() => phone.is("done"));
});

test("a page of the version before, which does not confirm, still gets everything", async () => {
  server.earlierVersion = true;
  await sendBig();
});

async function sendBig(): Promise<void> {
  const { phone, tablet, tabletId } = await twoDevices();
  await phone.device.send(tabletId(), [file("big", 2.5 * CHUNK_SIZE)]);
  await eventually(() => tablet.is("waiting"));
  await tablet.device.accept(tablet.first().id);
  await eventually(() => phone.is("done"));
  expect(downloads[0]?.content.size).toBe(2.5 * CHUNK_SIZE);
}

test("a browser without WebRTC", async () => {
  const { phone, tabletId } = await twoDevices();
  vi.stubGlobal("RTCPeerConnection", undefined);
  await phone.device.send(tabletId(), [file("a", 5)]);
  await eventually(() => phone.is("failed"));
  expect(phone.first().message).toMatch(/Use another browser/);
});

test("a transfer cancelled while its key is stored is not offered", async () => {
  const { phone, tablet, tabletId } = await twoDevices();
  const keep = phone.store.keepSendingKey.bind(phone.store);
  phone.store.keepSendingKey = async (...args) => {
    phone.device.cancel(phone.first().id);
    await keep(...args);
  };
  await phone.device.send(tabletId(), [file("a", 5)]);
  await eventually(() => phone.is("cancelled"));
  await pause(20);
  phone.is("cancelled");
  expect(tablet.device.state.transfers).toEqual([]);
});

test("keys of old tries go when the page starts", async () => {
  const store = new Store(`direct${++databases}`);
  await store.keepSendingKey("a".repeat(64), { tag: "1".repeat(32), secret: "2".repeat(32) });
  const DAY = 24 * 60 * 60 * 1000;
  await store.cleanUp(Date.now() + 6 * DAY);
  expect(await store.sendingKeys("a".repeat(64))).toHaveLength(1);
  await store.cleanUp(Date.now() + 8 * DAY);
  expect(await store.sendingKeys("a".repeat(64))).toEqual([]);
});

test("old transfers and unused rooms are cleaned up", async () => {
  const day = 24 * 60 * 60 * 1000;
  const now = Date.now();
  const store = new Store(`direct${++databases}`);
  const reconnect = { tag: "", secret: "" };
  const owner = "me";
  const put = async (id: string, age: number, downloaded: boolean) => {
    await store.putTransfer({ id, reconnect, owner, updated: now - age, downloaded });
    await store.putChunks(id, [{ file: 0, chunk: 0, data: new Uint8Array(1) }]);
  };
  await put("new", 6 * day, false);
  await put("old", 8 * day, false);
  await put("fresh download", 60_000, true);
  await put("old download", day, true);
  await store.putRoom({ room: "met", created: 0, used: true });
  await store.putRoom({ room: "never met", created: 0, used: false });
  await store.cleanUp(now);
  expect((await store.transfers()).map(({ id }) => id)).toEqual(["fresh download", "new"]);
  expect((await store.arrived("old")).chunks.size).toBe(0);
  expect((await store.arrived("new")).chunks.size).toBe(1);
  expect((await store.rooms()).map(({ room }) => room)).toEqual(["met"]);
});

test("a hidden address is replaced by the one the server sees", () => {
  const candidate = "candidate:1 1 udp 2113937151 1f4-5a.local 53124 typ host generation 0";
  expect(withAddress({ candidate, sdpMid: "0" }, "192.168.1.7")).toEqual({
    candidate: "candidate:1 1 udp 2113937151 192.168.1.7 53124 typ host generation 0",
    sdpMid: "0",
  });
  expect(withAddress({ candidate: candidate.replace("1f4-5a.local", "10.0.0.1") }, "x")).toBeNull();
});
