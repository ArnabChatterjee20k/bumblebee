import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { CHUNK_SIZE, encodeFrame, fileListHash } from "../chunk";
import { zip } from "../zip";
import { agreeOnNumber } from "./check-number";
import { WINDOW } from "./chunk-sender";
import { ControlStream } from "./link";
import type { Control, Offer, ReconnectKey } from "./messages";
import { Receiving } from "./receiving";
import { FolderSaver, settleUnfinished, whileSaving } from "./save";
import { Sending } from "./sending";
import { prove, type Session } from "./session";
import { SpaceToCome } from "./space";
import { Store, type TransferRecord } from "./store";
import { FakeFolder, FakeLink, FakeLocks, pause } from "./testing";

const DEVICE = "d".repeat(32);
const peer = { id: "p", name: "Pixel" };

// Only a hang should fail a test, never a slow machine.
vi.setConfig({ testTimeout: 60_000 });

let store: Store;
let downloads: { content: Blob; name: string }[];
let databases = 0;

beforeEach(() => {
  vi.useRealTimers();
  store = new Store(`test${++databases}`);
  downloads = [];
  vi.restoreAllMocks();
  vi.stubGlobal("navigator", { locks: new FakeLocks() });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const file = (path: string, content: BlobPart) => ({
  path,
  file: new File([content], path, { lastModified: 1_700_000_000_000 }),
});

/** Bytes that differ from chunk to chunk. */
function noise(size: number): Uint8Array<ArrayBuffer> {
  const words = new Uint32Array(Math.ceil(size / 4));
  for (let i = 0; i < words.length; i++) words[i] = Math.imul(i, 2_654_435_761);
  return new Uint8Array(words.buffer, 0, size);
}

const same = async (blob: Blob | undefined, bytes: Uint8Array) =>
  blob !== undefined && Buffer.compare(Buffer.from(await blob.arrayBuffer()), bytes) === 0;

const WAIT = { timeout: 50_000, interval: 1 };

const until = (check: () => boolean | undefined) =>
  vi.waitFor(() => expect(check()).toBe(true), WAIT);

const reaches = (session: Session, status: string) =>
  vi.waitFor(() => expect(session.status).toBe(status), WAIT);

const makeSending = async (files: { path: string; file: File }[]) =>
  new Sending("s", peer, files, "a".repeat(64), DEVICE, store, () => {});

const receive = (offer: Offer, key: ReconnectKey | null = null) =>
  new Receiving(
    `${offer.device}-${offer.transfer}`,
    peer,
    // A page that makes the key itself doesn't know that the sender told one.
    key ? { ...offer, reconnect: undefined } : offer,
    store,
    (content, name) => {
      downloads.push({ content, name });
      return () => {};
    },
    key,
    () => {},
  );

/** Connects a sender to a receiver, as the manager does. */
async function connect(
  sending: Sending,
  receiving?: Receiving,
  key: ReconnectKey | null = null,
): Promise<{ receiving: Receiving; links: [FakeLink, FakeLink] }> {
  const links = FakeLink.pair();
  const control = new ControlStream(links[1]);
  sending.attach(new ControlStream(links[0]));
  if (receiving) {
    await control.next(); // the sender's proof
    const proof = await prove(receiving.reconnectKey.secret, "receiver", control);
    control.send({ type: "known", proof });
  }
  const offer = (await control.next()) as Offer;
  control.checkNumber = await agreeOnNumber(control, offer);
  if (receiving) {
    receiving.continue(control);
    return { receiving, links };
  }
  const fresh = receive(offer, key);
  fresh.ask(control);
  return { receiving: fresh, links };
}

test("a file arrives, and its chunks go when the transfer is dismissed", async () => {
  const content = noise(2 * CHUNK_SIZE + 5);
  const sending = await makeSending([file("trip/film.mp4", content)]);
  const { receiving } = await connect(sending);
  expect(receiving.snapshot).toMatchObject({ status: "waiting", label: "trip", files: 1 });
  expect(receiving.snapshot.savedTo).toBe(null);
  await reaches(sending, "waiting");
  await receiving.accept();
  await reaches(sending, "done");
  await reaches(receiving, "done");
  expect(receiving.snapshot.savedTo).toBe("downloads");
  expect(sending.snapshot.savedTo).toBe(null);
  expect(downloads[0]?.name).toBe("film.mp4");
  expect(await same(downloads[0]?.content, content)).toBe(true);
  receiving.downloadAgain();
  expect(downloads[1]?.name).toBe("film.mp4");
  expect(await same(downloads[1]?.content, content)).toBe(true);
  expect(sending.snapshot.transferred).toBe(content.length);
  expect(receiving.snapshot.transferred).toBe(content.length);
  expect((await store.arrived(receiving.id)).chunks.size).toBe(1);
  await receiving.dismiss(async () => false);
  expect((await store.arrived(receiving.id)).chunks.size).toBe(0);
  expect(await store.transfers()).toEqual([]);
});

test("thousands of small and empty files need few messages", async () => {
  const files = Array.from({ length: 2000 }, (_, i) => file(`many/${i}`, i % 5 ? `n${i}` : ""));
  const sending = await makeSending(files);
  const { receiving, links } = await connect(sending);
  const folder = new FakeFolder();
  await receiving.accept(folder.handle);
  await reaches(sending, "done");
  await reaches(receiving, "done");
  const contents = await folder.contents();
  expect(Object.keys(contents)).toHaveLength(2000);
  expect(contents["many/1234"]).toBe("n1234");
  expect(contents["many/5"]).toBe("");
  expect(links[1].controlSent.length).toBeLessThan(200);
  expect(await store.transfers()).toEqual([]);
});

// Chrome ends the page about once in 10,000 times when that is done.
test.each([
  ["folder", 0],
  ["zip", 1],
])("a %s of many files makes few new Blobs from stored ones", async (kind, most) => {
  const files = [file("big", noise(2 * CHUNK_SIZE)), ...["a", "b", "c"].map((n) => file(n, n))];
  const sending = await makeSending(files);
  const { receiving } = await connect(sending);
  let made = 0;
  vi.stubGlobal(
    "Blob",
    new Proxy(Blob, {
      construct(target, [parts = [], options]) {
        if (parts.some((part: unknown) => part instanceof target)) made++;
        return new target(parts, options);
      },
    }),
  );
  const { slice } = Blob.prototype;
  vi.spyOn(Blob.prototype, "slice").mockImplementation(function (this: Blob, ...range) {
    if (!(this instanceof File)) made++; // the sender reads its files like this
    return slice.apply(this, range);
  });
  const folder = new FakeFolder();
  await receiving.accept(kind === "folder" ? folder.handle : undefined);
  await vi.waitFor(
    () => expect(receiving.snapshot).toMatchObject({ status: "done", message: null }),
    WAIT,
  );
  expect(made).toBe(most);
  if (kind === "folder") expect(folder.files.get("big")?.size).toBe(2 * CHUNK_SIZE);
});

test("only empty files", async () => {
  const sending = await makeSending([file("a", ""), file("b", "")]);
  const { receiving } = await connect(sending);
  await receiving.accept();
  await reaches(sending, "done");
  await reaches(receiving, "done");
  expect(downloads[0]?.name).toBe("a and 1 more.zip");
});

test("a damaged chunk is sent again", async () => {
  const content = noise(CHUNK_SIZE + 10);
  const sending = await makeSending([file("a", content)]);
  const { receiving, links } = await connect(sending);
  let damaged = 0;
  links[0].tamper = (bytes) => {
    if (damaged++ === 3) bytes[100] = (bytes[100] ?? 0) ^ 1;
  };
  await receiving.accept();
  await reaches(sending, "done");
  await reaches(receiving, "done");
  expect(links[1].controlSent.filter((text) => text.includes('"resend"'))).toHaveLength(1);
  expect(await same(downloads[0]?.content, content)).toBe(true);
  expect(sending.snapshot.transferred).toBe(content.length);
});

test("a connection that damages everything ends the transfer", async () => {
  const sending = await makeSending([file("a", "hello")]);
  const { receiving, links } = await connect(sending);
  links[0].tamper = (bytes) => {
    bytes[bytes.length - 1] = 0;
  };
  await receiving.accept();
  await reaches(receiving, "failed");
  await reaches(sending, "cancelled");
});

test("a device that got full without a connection says so when it is back", async () => {
  const sending = await makeSending([file("a", noise(3 * CHUNK_SIZE))]);
  const { receiving, links } = await connect(sending);
  let fill = () => {};
  store.putChunks = () =>
    new Promise((_, reject) => {
      fill = () => reject(new DOMException("", "QuotaExceededError"));
    });
  await receiving.accept();
  await reaches(sending, "active");
  await until(() => links[0].dataSent > 3 * CHUNK_SIZE);
  links[0].cut();
  await reaches(sending, "reconnecting");
  await reaches(receiving, "reconnecting");
  fill();
  await reaches(receiving, "failed");
  await connect(sending, receiving);
  await reaches(sending, "failed");
  expect(sending.snapshot.message).toMatch(/Pixel has no space left/);
});

test.each([0, 1, 100, 129, 300])("continues after a drop at message %i", async (cutAt) => {
  const content = noise(3 * CHUNK_SIZE);
  const sending = await makeSending([file("a", content), file("b", "bee")]);
  const { receiving, links } = await connect(sending);
  let count = 0;
  links[0].tamper = () => {
    if (count++ === cutAt) links[0].cut();
  };
  await receiving.accept();
  await reaches(sending, "reconnecting");
  await reaches(receiving, "reconnecting");
  expect(sending.searchTag).toBe(receiving.reconnectKey.tag);

  const again = await connect(sending, receiving);
  await reaches(sending, "done");
  await reaches(receiving, "done");
  expect(receiving.snapshot.transferred).toBe(content.length + 3);
  expect(downloads).toHaveLength(1);
  // Whole chunks that had arrived were not sent again.
  const whole = Math.floor(cutAt / 129) * CHUNK_SIZE;
  expect(again.links[0].dataSent).toBeLessThan(content.length - whole + 1000);
});

test("a drop before the end was heard still ends well", async () => {
  const sending = await makeSending([file("a", "hello")]);
  const { receiving, links } = await connect(sending);
  const send = links[1].sendControl.bind(links[1]);
  links[1].sendControl = (text) => (text.includes('"done"') ? links[1].cut() : send(text));
  await receiving.accept();
  await reaches(receiving, "done");
  await reaches(sending, "reconnecting");
  await connect(sending, receiving);
  await reaches(sending, "done");
  expect(downloads).toHaveLength(1);
});

test("both pages can reload and still continue from what is stored", async () => {
  const content = noise(3 * CHUNK_SIZE);
  const files = [file("a", content)];
  const { receiving, links } = await connect(await makeSending(files));
  links[0].stopAfter = 2.5 * CHUNK_SIZE;
  await receiving.accept();
  await until(() => receiving.snapshot.transferred >= CHUNK_SIZE);
  links[0].cut();

  const sending = await makeSending(files);
  const again = await connect(sending);
  await until(() => again.receiving.snapshot.transferred >= CHUNK_SIZE);
  expect(again.receiving.status).toBe("waiting");
  await again.receiving.accept();
  await reaches(again.receiving, "done");
  expect(again.links[0].dataSent).toBeLessThan(content.length);
  expect(await same(downloads[0]?.content, content)).toBe(true);
});

test("a drop before the sender heard the yes", async () => {
  const sending = await makeSending([file("a", "hello")]);
  const { receiving, links } = await connect(sending);
  const send = links[1].sendControl.bind(links[1]);
  links[1].sendControl = (text) => (text.includes('"accept"') ? links[1].cut() : send(text));
  await receiving.accept();
  await reaches(receiving, "reconnecting");
  await reaches(sending, "reconnecting");
  expect(sending.searchTag).toBe(receiving.reconnectKey.tag);
  await connect(sending, receiving);
  await reaches(sending, "done");
  await reaches(receiving, "done");
});

test("a device that never accepted and is gone is given up", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const sending = await makeSending([file("a", "hello")]);
  const { links } = await connect(sending);
  links[1].cut();
  await vi.waitFor(() => expect(sending.status).toBe("reconnecting"));
  await vi.advanceTimersByTimeAsync(20_000);
  expect(sending.status).toBe("failed");
});

test("goes on with a receiver whose page makes the key itself", async () => {
  const sending = await makeSending([file("a", noise(3 * CHUNK_SIZE))]);
  const own = { tag: "1".repeat(32), secret: "2".repeat(32) };
  const { receiving, links } = await connect(sending, undefined, own);
  links[0].stopAfter = 1.5 * CHUNK_SIZE;
  await receiving.accept();
  await until(() => receiving.snapshot.transferred > 0);
  links[0].cut();
  await reaches(sending, "reconnecting");
  expect(sending.searchTag).toBe(own.tag);
  await connect(sending, receiving);
  await reaches(sending, "done");
});

const strangeKey = { tag: "1".repeat(32), secret: "0".repeat(32) };

test.each<[Control]>([
  [{ type: "known", proof: "0".repeat(64) }],
  [{ type: "accept", missing: [[0, [0, 1]]], reconnect: strangeKey }],
  [{ type: "done" }],
  [{ type: "cancel" }],
  [{ type: "decline" }],
  [{ type: "pinNeeded", wrong: false }],
])("after a drop a stranger is not believed: %j", async (lie) => {
  const sending = await makeSending([file("a", noise(3 * CHUNK_SIZE))]);
  const { receiving, links } = await connect(sending);
  links[0].stopAfter = 2.5 * CHUNK_SIZE;
  await receiving.accept();
  await until(() => receiving.snapshot.transferred > 0);
  links[0].cut();
  await reaches(sending, "reconnecting");

  const [link, strange] = FakeLink.pair();
  const stranger = new ControlStream(strange);
  const attached = sending.attach(new ControlStream(link), { id: "x", name: "Stranger" });
  await stranger.next();
  stranger.send(lie);
  stranger.send({ type: "done" });
  await attached;
  expect(sending.snapshot).toMatchObject({ status: "reconnecting", peer });
  expect(link.controlSent.map((text) => JSON.parse(text).type)).toEqual(["known"]);
  expect(link.dataSent).toBe(0);

  await connect(sending, receiving);
  await reaches(sending, "done");
  await reaches(receiving, "done");
});

test.each([false, true])("one offer gives one number, accepted: %s", async (accepted) => {
  const sending = await makeSending([file("a", "hello")]);
  let key: ReconnectKey | undefined;
  const numbers = new Set<string | null>();
  const connectAgain = async () => {
    const [link, other] = FakeLink.pair();
    const control = new ControlStream(other);
    sending.attach(new ControlStream(link));
    if (key) {
      await control.next();
      control.send({ type: "known", proof: await prove(key.secret, "receiver", control) });
    }
    const offer = (await control.next()) as Offer;
    key ??= offer.reconnect;
    if (offer.commitment) control.send({ type: "random", part: "1".repeat(32) });
    if (offer.commitment) expect((await control.next())?.type).toBe("random");
    await until(() => sending.snapshot.checkNumber !== null);
    numbers.add(sending.snapshot.checkNumber);
    return { control, other };
  };
  for (let i = 0; i < 8; i++) {
    const { control, other } = await connectAgain();
    if (accepted && key) control.send({ type: "accept", missing: [[0, [0]]], reconnect: key });
    if (accepted) await reaches(sending, "active");
    other.cut();
    await reaches(sending, "reconnecting");
  }
  const { control } = await connectAgain();
  control.send({ type: "random", part: "2".repeat(32) });
  await reaches(sending, "failed");
  numbers.add(sending.snapshot.checkNumber);
  expect(numbers.size).toBe(1);
  expect(sending.snapshot.numberMissing).toBe(false);
});

test("both sides say when there is no check number", async () => {
  const [link, other] = FakeLink.pair();
  const sending = await makeSending([file("a", noise(3 * CHUNK_SIZE))]);
  sending.attach(new ControlStream(link));
  const control = new ControlStream(other);
  const offer = (await control.next()) as Offer;
  expect(sending.snapshot.numberMissing).toBe(false);
  // Accepting without telling a part.
  control.send({ type: "accept", missing: [], reconnect: strangeKey });
  await reaches(sending, "active");
  expect(sending.snapshot).toMatchObject({ checkNumber: null, numberMissing: true });

  const { receiving } = await connect(await makeSending([file("a", "hello")]));
  expect(receiving.snapshot.numberMissing).toBe(false);
  const without = receive({ ...offer, commitment: undefined });
  without.ask(new ControlStream(FakeLink.pair()[0]));
  expect(without.snapshot).toMatchObject({ checkNumber: null, numberMissing: true });
});

test("a new try with a number takes back that there is none", async () => {
  const { receiving } = await connect(await makeSending([file("a", noise(3 * CHUNK_SIZE))]));
  receiving.checkNumber = null;
  await receiving.accept();
  const control = new ControlStream(FakeLink.pair()[0]);
  control.checkNumber = "654321";
  receiving.continue(control, strangeKey);
  expect(receiving.snapshot).toMatchObject({ checkNumber: "654321", numberMissing: false });
});

test("a sender that waits without a number says so", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const [link, other] = FakeLink.pair();
  const sending = await makeSending([file("a", "hello")]);
  sending.attach(new ControlStream(link));
  await new ControlStream(other).next();
  await vi.advanceTimersByTimeAsync(3000);
  expect(sending.snapshot).toMatchObject({ status: "waiting", numberMissing: true });
});

test("what was never accepted cannot be done", async () => {
  const [link, other] = FakeLink.pair();
  const sending = await makeSending([file("a", "hello")]);
  sending.attach(new ControlStream(link));
  new ControlStream(other).send({ type: "done" });
  await until(() => sending.ended);
  expect(sending.status).toBe("failed");
});

test("the sender hears that it was cancelled while the connection was lost", async () => {
  const sending = await makeSending([file("a", noise(3 * CHUNK_SIZE))]);
  const { receiving, links } = await connect(sending);
  links[0].stopAfter = 1.5 * CHUNK_SIZE;
  await receiving.accept();
  await until(() => receiving.snapshot.transferred > 0);
  links[0].cut();
  await reaches(sending, "reconnecting");
  receiving.cancel();
  await connect(sending, receiving);
  await reaches(sending, "cancelled");
});

test.each(["send", "receive"] as const)(
  "the %s side can pause, resume and cancel",
  async (side) => {
    const sending = await makeSending([file("a", noise(4 * CHUNK_SIZE))]);
    const { receiving, links } = await connect(sending);
    const [actor, other] = side === "send" ? [sending, receiving] : [receiving, sending];
    await receiving.accept();
    await reaches(sending, "active");
    actor.pause();
    await reaches(other, "paused");
    expect(actor.status).toBe("paused");
    const sent = links[0].dataSent;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(links[0].dataSent).toBeLessThanOrEqual(sent + 2 * links[0].maxMessage);

    // The pause survives a new connection.
    links[0].cut();
    await reaches(sending, "reconnecting");
    await connect(sending, receiving);
    await reaches(sending, "paused");
    await reaches(receiving, "paused");

    other.resume();
    await reaches(actor, "active");
    actor.cancel();
    await reaches(other, "cancelled");
    expect(actor.status).toBe("cancelled");
  },
);

test("declining", async () => {
  const sending = await makeSending([file("a", "x")]);
  const { receiving } = await connect(sending);
  receiving.decline();
  await reaches(sending, "declined");
});

test("a sender that leaves before the answer", async () => {
  const sending = await makeSending([file("a", "x")]);
  const { receiving, links } = await connect(sending);
  links[0].cut();
  await reaches(receiving, "failed");
  await reaches(sending, "failed");
});

const TB = 1024 ** 4;
const claims = (count: number, size: number): Offer => ({
  type: "offer",
  device: DEVICE,
  transfer: "a".repeat(64),
  label: "claims",
  files: Array.from({ length: count }, (_, i) => ({ path: `${i}`, size, modified: 1 })),
});

test("an offer with invented sizes costs nothing and can't be accepted", async () => {
  const receiving = receive(claims(100, 10 * TB));
  const [link] = FakeLink.pair();
  const before = process.memoryUsage().heapUsed;
  receiving.ask(new ControlStream(link));
  await store.transfer(receiving.id);
  await pause(50);
  expect(process.memoryUsage().heapUsed - before).toBeLessThan(500_000_000);
  expect(receiving.snapshot).toMatchObject({ status: "waiting", transferred: 0 });
  await receiving.accept();
  await reaches(receiving, "failed");
  expect(receiving.snapshot.message).toMatch(/too much to send at once/);
  expect(link.controlSent.join()).toMatch(/cancel/);
});

test("a file of 100 GB can be accepted", async () => {
  const receiving = receive(claims(1, 100e9));
  const [link, other] = FakeLink.pair();
  const sender = new ControlStream(other);
  receiving.ask(new ControlStream(link));
  await receiving.accept();
  const accept = await sender.next();
  expect(accept?.type === "accept" && accept.missing[0]?.[1].length).toBe(11_921);
});

test("at most 64 MiB are on their way without being stored", async () => {
  const chunk = new Blob([noise(CHUNK_SIZE)]);
  const big = new File(Array(12).fill(chunk), "big");
  const sending = await makeSending([{ path: "big", file: big }]);
  const { receiving, links } = await connect(sending);
  let release = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const put = store.putChunks.bind(store);
  store.putChunks = async (...args) => {
    await blocked;
    return put(...args);
  };
  await receiving.accept();
  await until(() => links[0].dataSent >= WINDOW);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(links[0].dataSent).toBeLessThan(WINDOW + 1000);
  release();
  await reaches(receiving, "done");
  await reaches(sending, "done");
});

test("a chosen folder keeps what was in it", async () => {
  const folder = new FakeFolder();
  folder.files.set("a.txt", new Blob(["old"]));
  folder.files.set("photos", new Blob(["a file, not a folder"]));
  const sending = await makeSending([
    file("a.txt", "new"),
    file("photos/b.txt", "b"),
    file("photos/CON", "c"),
    file("photos/link.lnk", "l"),
    file("x:y", "1"),
    file("x?y", "2"),
  ]);
  const { receiving } = await connect(sending);
  await receiving.accept(folder.handle);
  await reaches(receiving, "done");
  expect(receiving.snapshot.savedTo).toBe("folder");
  expect(await folder.contents()).toEqual({
    "a.txt": "old",
    "a (1).txt": "new",
    photos: "a file, not a folder",
    "photos (1)/b.txt": "b",
    "photos (1)/_CON": "c",
    "photos (1)/link.lnk_": "l",
    x_y: "1",
    "x_y (1)": "2",
  });
});

// Each transfer has its own saver, also in other tabs. Without locks there is only this page.
test.each([
  ["with locks", new FakeLocks()],
  ["without locks", undefined],
])("two transfers into one folder never replace each other's files, %s", async (_, locks) => {
  vi.stubGlobal("navigator", { locks });
  const folder = new FakeFolder();
  const paths = ["Goa trip/a.jpg", "Goa trip/day 1/a.jpg", "Goa trip", "b.jpg", "b.jpg"];
  const save = (content: string) => {
    const saver = new FolderSaver(folder.handle);
    return paths.map((path) => saver.save(path, [new Blob([content])], () => pause(1)));
  };
  const places = await Promise.all([...save("one"), ...save("two")]);
  const contents = await folder.contents();
  expect(places.map(({ path }) => contents[path])).toEqual([
    ...paths.map(() => "one"),
    ...paths.map(() => "two"),
  ]);
  expect(Object.keys(contents)).toHaveLength(places.length);
  expect(Object.keys(contents)).toContain("Goa trip/day 1/a (1).jpg");
});

test("a file that another program puts there in the last moment stays", async () => {
  const folder = new FakeFolder();
  const theirs = new Blob(["theirs"]);
  await new FolderSaver(folder.handle).save("a.txt", [new Blob(["ours"])], async ({ path }) => {
    if (path === "a.txt") folder.files.set(path, theirs);
  });
  expect(await folder.contents()).toEqual({ "a.txt": "theirs", "a (1).txt": "ours" });
});

test("files saved before a drop are not sent or saved twice", async () => {
  const folder = new FakeFolder();
  const files = [file("small", "s"), file("big", noise(3 * CHUNK_SIZE))];
  const sending = await makeSending(files);
  const { receiving, links } = await connect(sending);
  links[0].stopAfter = 2 * CHUNK_SIZE;
  await receiving.accept(folder.handle);
  await vi.waitFor(
    async () =>
      expect((await store.arrived(receiving.id)).saved).toMatchObject([{ file: 0, path: "small" }]),
    WAIT,
  );
  links[0].cut();
  await reaches(sending, "reconnecting");
  await connect(sending, receiving);
  await reaches(receiving, "done");
  expect([...folder.files.keys()].sort()).toEqual(["big", "small"]);
});

test("without a folder the second time, files saved in the first are sent again", async () => {
  const files = [file("small", "s"), file("big", noise(3 * CHUNK_SIZE))];
  const { receiving, links } = await connect(await makeSending(files));
  links[0].stopAfter = 2 * CHUNK_SIZE;
  await receiving.accept(new FakeFolder().handle);
  await vi.waitFor(
    async () => expect((await store.arrived(receiving.id)).saved).toHaveLength(1),
    WAIT,
  );
  links[0].cut();
  const again = await connect(await makeSending(files));
  await again.receiving.accept();
  await reaches(again.receiving, "done");
  expect(downloads[0]?.content.size).toBeGreaterThan(3 * CHUNK_SIZE + 1);
});

test.each([
  ["another folder", true],
  ["the same folder, where one was deleted and one was changed", false],
])("into %s the second time, everything ends up there", async (_, other) => {
  const files = [
    file("a/one", "1"),
    file("a/two", "22"),
    file("three", "333"),
    file("big", noise(3 * CHUNK_SIZE)),
  ];
  const first = new FakeFolder();
  const old = await connect(await makeSending(files));
  old.links[0].stopAfter = 2 * CHUNK_SIZE;
  await old.receiving.accept(first.handle);
  await vi.waitFor(
    async () => expect((await store.arrived(old.receiving.id)).saved).toHaveLength(3),
    WAIT,
  );
  old.links[0].cut();

  const second = other ? new FakeFolder() : first;
  first.folders.get("a")?.files.delete("one");
  first.files.set("three", new Blob(["abc"]));
  const again = await connect(await makeSending(files));
  await again.receiving.accept(second.handle);
  await reaches(again.receiving, "done");
  const { big, ...small } = await second.contents();
  expect(big?.length).toBeGreaterThan(0);
  expect(small).toEqual(
    other
      ? { "a/one": "1", "a/two": "22", three: "333" }
      : { "a/one": "1", "a/two": "22", three: "abc", "three (1)": "333" },
  );
});

test("what an earlier version of the page noted as saved is fetched again", async () => {
  const files = [file("small", "s"), file("other", "o")];
  const { receiving } = await connect(await makeSending(files));
  await store.transfers(); // creates the database
  await new Promise<void>((resolve) => {
    indexedDB.open(`test${databases}`).onsuccess = (event) => {
      const database = (event.target as IDBOpenDBRequest).result;
      const change = database.transaction("saved", "readwrite");
      change.objectStore("saved").put(true, [receiving.id, 0]);
      change.oncomplete = () => resolve();
    };
  });
  const folder = new FakeFolder();
  await receiving.accept(folder.handle);
  await reaches(receiving, "done");
  expect(await folder.contents()).toEqual({ small: "s", other: "o" });
});

test("two tabs that save into different folders both end up with everything", async () => {
  const files = [file("small", "s"), file("big", noise(3 * CHUNK_SIZE))];
  const folders = [new FakeFolder(), new FakeFolder()] as const;
  const one = await makeSending(files);
  const first = await connect(one);
  first.links[0].stopAfter = 2 * CHUNK_SIZE;
  await first.receiving.accept(folders[0].handle);
  await until(() => folders[0].files.get("small")?.size === 1);

  const second = await connect(await makeSending(files));
  second.links[0].stopAfter = 2 * CHUNK_SIZE;
  await second.receiving.accept(folders[1].handle);
  await until(() => folders[1].files.get("small")?.size === 1);

  first.links[0].cut();
  await reaches(one, "reconnecting");
  await connect(one, first.receiving);
  await reaches(first.receiving, "done");
  expect([...folders[0].files.keys()].sort()).toEqual(["big", "small"]);
  expect(folders[0].files.get("big")?.size).toBe(3 * CHUNK_SIZE);
});

test("a page closed while saving leaves no empty file once the folder is chosen again", async () => {
  const files = [file("one", "1"), file("two", "22")];
  const folder = new FakeFolder();
  folder.closeWhileWriting = "two";
  const old = await connect(await makeSending(files));
  await old.receiving.accept(folder.handle);
  await until(() => folder.files.has("two"));
  await vi.waitFor(
    async () => expect((await store.arrived(old.receiving.id)).saved).toHaveLength(1),
    WAIT,
  );
  expect(await folder.contents()).toEqual({ one: "1", two: "" });
  old.links[0].cut();

  vi.stubGlobal("navigator", { locks: new FakeLocks() });
  folder.closeWhileWriting = null;
  const again = await connect(await makeSending(files));
  await again.receiving.accept(folder.handle);
  await reaches(again.receiving, "done");
  expect(await folder.contents()).toEqual({ one: "1", two: "22" });
});

test("what a closed page left in the folder is recognised, and nothing else", async () => {
  const folder = new FakeFolder();
  const saver = new FolderSaver(folder.handle);
  const record = { reconnect: { tag: "", secret: "" }, updated: 0, downloaded: false };
  await store.putTransfer({ ...record, id: "t", owner: "me" });
  const now = Date.now();
  const left: [path: string, content: string | null, modified: number][] = [
    ["empty", "", now],
    ["empty before that", "", now - 60_000],
    ["whole", "text", now],
    ["changed", "test", now],
    ["written to", "text and more", now],
    ["not made", null, now],
  ];
  for (const [file, [path, content, lastModified]] of left.entries()) {
    if (content !== null) folder.files.set(path, new File([content], path, { lastModified }));
    await store.putChunks("t", [{ file, chunk: 0, data: new TextEncoder().encode("text") }]);
    await store.markUnfinished("t", { file, path, size: 0, modified: now }, "me");
  }
  const before = [...folder.files.keys()];

  await whileSaving("t", () => settleUnfinished(store, "t", "me", saver));
  expect([...folder.files.keys()]).toEqual(before);
  await settleUnfinished(store, "t", "me", saver);
  expect([...folder.files.keys()]).toEqual(before.filter((path) => path !== "empty"));
  expect((await store.arrived("t")).saved).toEqual([
    { file: 2, path: "whole", size: 4, modified: now },
  ]);
});

// As in two tabs: the page of the first try does not know of the second.
test.each(["cancelled", "still going"])(
  "a first try that is %s never deletes what a second one counts on",
  async (first) => {
    const contents = [noise(2 * CHUNK_SIZE), noise(CHUNK_SIZE)];
    const files = contents.map((content, i) => file(`${i}`, content));
    const old = await connect(await makeSending(files));
    const folder = new FakeFolder();
    let finishSaving = () => {};
    const saving = new Promise<void>((resolve) => {
      finishSaving = resolve;
    });
    const markSaved = store.markSaved.bind(store);
    store.markSaved = async (...args) => {
      await saving;
      await markSaved(...args);
    };
    await old.receiving.accept(folder.handle);
    await reaches(old.receiving, "saving");
    if (first === "cancelled") old.receiving.cancel();

    const sending = await makeSending(files);
    const again = await connect(sending);
    const read = store.arrived.bind(store);
    store.arrived = async (id) => {
      const arrived = await read(id);
      finishSaving(); // the worst moment
      await pause(20);
      return arrived;
    };
    await again.receiving.accept();
    await reaches(again.receiving, "done");
    await reaches(sending, "done");
    const headers = 2 * (30 + 1 + 46 + 1) + 22;
    expect(downloads[0]?.content.size).toBe(3 * CHUNK_SIZE + headers);
  },
);

/** In newer browsers a full disk has a type of its own. */
class QuotaExceededError extends DOMException {
  constructor() {
    super("", "QuotaExceededError");
  }
  get [Symbol.toStringTag]() {
    return "QuotaExceededError";
  }
}

test("the sender hears that all is well only after saving", async () => {
  const folder = new FakeFolder();
  folder.writeError = new QuotaExceededError();
  const sending = await makeSending([file("a", "x")]);
  const { receiving } = await connect(sending);
  await receiving.accept(folder.handle);
  await reaches(receiving, "failed");
  expect(receiving.snapshot.message).toMatch(/This device is out of space/);
  await reaches(sending, "failed");
  expect(sending.snapshot.message).toMatch(/Pixel doesn’t have enough space for this/);
});

test("a transfer never ends well when stored chunks are gone", async () => {
  const sending = await makeSending([file("a", "hello"), file("b", "bee")]);
  const { receiving } = await connect(sending);
  const read = store.pieces.bind(store);
  store.pieces = async (id, index) => {
    if (index === 1) {
      const { owner } = (await store.transfer(id)) as TransferRecord;
      await store.markSaved(id, { file: index, path: "b", size: 3, modified: 1 }, owner);
    }
    return read(id, index);
  };
  await receiving.accept();
  await reaches(receiving, "failed");
  expect(receiving.snapshot.message).toMatch(/Send the same files again/);
  await reaches(sending, "failed");
  expect(sending.snapshot.message).toMatch(/Pixel can’t store/);
  expect(downloads).toEqual([]);
});

test("when the browser deleted what was stored, the transfer ends at once and leaves nothing", async () => {
  const sending = await makeSending([file("a", noise(20 * CHUNK_SIZE))]);
  const { receiving } = await connect(sending);
  const put = store.putChunks.bind(store);
  let writes = 0;
  store.putChunks = async (...args) => {
    await put(...args);
    const record = await store.transfer(receiving.id);
    if (writes++ === 0 && record) await store.forget(receiving.id, record.owner);
  };
  await receiving.accept();
  await reaches(receiving, "failed");
  expect(receiving.snapshot.message).toMatch(/This device can’t store/);
  await reaches(sending, "failed");
  expect(sending.snapshot.message).toMatch(/Pixel can’t store/);
  expect(writes).toBe(1);
  expect((await store.arrived(receiving.id)).chunks.size).toBe(0);
});

async function acceptWithBrokenDisk(errorName: string) {
  const sending = await makeSending([file("a", noise(3 * CHUNK_SIZE))]);
  const { receiving } = await connect(sending);
  const put = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    if (args[0] instanceof Blob)
      throw new DOMException("Failed to write blobs (IOError)", errorName);
    return put.apply(this, args);
  });
  await receiving.accept();
  return { sending, receiving };
}

test("full storage gives a clear message and keeps what arrived", async () => {
  const sending = await makeSending([file("a", noise(3 * CHUNK_SIZE))]);
  const { receiving } = await connect(sending);
  const put = store.putChunks.bind(store);
  let count = 0;
  store.putChunks = async (...args) => {
    if (count++ > 0) throw new DOMException("", "QuotaExceededError");
    return put(...args);
  };
  await receiving.accept();
  await reaches(receiving, "failed");
  expect(receiving.snapshot.message).toMatch(/this page store only 8.3 MB/);
  await reaches(sending, "failed");
  expect(sending.snapshot.message).toMatch(/Pixel has space for only 8.3 MB/);
  expect(sending.snapshot.unsent).toBeNull();
  expect((await store.arrived(receiving.id)).chunks.size).toBe(1);
});

test("the copy of a download goes after an hour, also on an open page", async () => {
  const sending = await makeSending([file("a", "hello")]);
  const { receiving } = await connect(sending);
  let anHourLater = () => {};
  const later = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, time?: number) => {
    if (time !== 60 * 60 * 1000) return later(work, time);
    anHourLater = work;
  }) as typeof setTimeout);
  await receiving.accept();
  await reaches(receiving, "done");
  expect(receiving.snapshot.held).toBe(5);
  anHourLater();
  await until(() => receiving.snapshot.held === 0);
  expect(await store.transfers()).toEqual([]);
});

test("after a deletion it waits until the browser has freed the space, and only then", async () => {
  const sending = await makeSending([file("a", noise(3 * CHUNK_SIZE))]);
  const { receiving } = await connect(sending);
  const put = store.putChunks.bind(store);
  let isFreed = false;
  store.putChunks = async (...args) => {
    if (!isFreed) throw new DOMException("", "QuotaExceededError");
    return put(...args);
  };
  store.spaceToCome.deleted(5 * CHUNK_SIZE, null);
  await receiving.accept();
  await until(() => /^Waiting a moment/.test(receiving.snapshot.message ?? ""));
  expect(receiving.status).toBe("active");
  isFreed = true;
  await reaches(receiving, "done");
  await reaches(sending, "done");
});

test("the sender reads that the other device waits for space, before and while it sends", async () => {
  const sending = await makeSending([file("a", noise(3 * CHUNK_SIZE))]);
  const { receiving } = await connect(sending);
  let isFreed = false;
  const whenFreed = <T extends unknown[]>(write: (...args: T) => Promise<void>) =>
    vi.fn(async (...args: T) => {
      if (!isFreed) throw new DOMException("", "QuotaExceededError");
      return write(...args);
    });
  store.putTransfer = whenFreed(store.putTransfer.bind(store));
  const putChunks = store.putChunks.bind(store);
  store.putChunks = async (...args) => {
    isFreed = false;
    store.putChunks = whenFreed(putChunks);
    return store.putChunks(...args);
  };
  const saysSo = () => /^Pixel waits until/.test(sending.snapshot.message ?? "");
  store.spaceToCome.deleted(5 * CHUNK_SIZE, null);
  await receiving.accept();
  await until(saysSo);
  expect(sending.status).toBe("waiting");
  isFreed = true;
  await until(() => sending.status === "active" && !saysSo());
  await until(saysSo);
  expect(sending.status).toBe("active");
  isFreed = true;
  await reaches(sending, "done");
  expect(sending.snapshot.message).toBeNull();
});

test("a cancel while the first record waits for space leaves nothing behind", async () => {
  const { receiving } = await connect(await makeSending([file("a", "x")]));
  const put = vi.spyOn(store, "putTransfer");
  put.mockRejectedValueOnce(new DOMException("", "QuotaExceededError"));
  store.spaceToCome.deleted(5 * CHUNK_SIZE, null);
  await receiving.accept();
  await until(() => put.mock.calls.length === 1);
  receiving.cancel();
  await pause(1500);
  expect(put).toHaveBeenCalledOnce();
  expect(await store.transfers()).toEqual([]);
});

describe("space that was deleted", () => {
  const MB = 1e6;
  let usage = 0;
  const onFree = vi.fn();
  let space: SpaceToCome;

  beforeEach(() => {
    vi.useFakeTimers();
    onFree.mockClear();
    vi.stubGlobal("navigator", { storage: { estimate: async () => ({ quota: 1e12, usage }) } });
    space = new SpaceToCome(onFree);
  });
  afterEach(() => vi.useRealTimers());

  test("is there again when the browser counts it no more", async () => {
    usage = 100 * MB;
    space.deleted(40 * MB, usage);
    space.stored(10 * MB); // something else goes on meanwhile
    usage = 109 * MB;
    await vi.advanceTimersByTimeAsync(1200);
    expect(space.state).toBe("awaited");
    usage = 70 * MB;
    await vi.advanceTimersByTimeAsync(600);
    expect(space.state).toBe("free");
    expect(onFree).toHaveBeenCalledOnce();
  });

  test("is not awaited when it is too little to matter", () => {
    usage = 15_500; // more than before, as the notes about the deletion take space too
    space.deleted(100, 11_108);
    expect(space.state).toBe("free");
    expect(vi.getTimerCount()).toBe(0);
  });

  test("is not looked for for ever", async () => {
    usage = 100 * MB;
    space.deleted(40 * MB, usage);
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(space.state).toBe("unknown");
    expect(vi.getTimerCount()).toBe(0);
    expect(onFree).toHaveBeenCalledOnce();
    space.deleted(40 * MB, usage);
    usage = 60 * MB;
    await vi.advanceTimersByTimeAsync(600);
    expect(space.state).toBe("free");
  });

  test("is not called free when the browser gives no number", async () => {
    vi.stubGlobal("navigator", {});
    space.deleted(40 * MB, null);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(space.state).toBe("awaited");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(space.state).toBe("unknown");
  });

  test("is counted from now when an earlier wait took too long", async () => {
    usage = 100 * MB;
    space.deleted(40 * MB, usage);
    await vi.advanceTimersByTimeAsync(60_000);
    space.deleted(20 * MB, usage);
    usage = 80 * MB;
    await vi.advanceTimersByTimeAsync(600);
    expect(space.state).toBe("free");
  });
});

test("counting what is held never reads the pieces, or their space would stay taken", async () => {
  const sending = await makeSending([file("a", noise(2 * CHUNK_SIZE + 5)), file("b", "bee")]);
  const { receiving } = await connect(sending);
  await receiving.accept();
  await reaches(receiving, "done");
  const readAll = vi.spyOn(IDBObjectStore.prototype, "getAll");
  expect(await store.heldBytes(receiving.id)).toBe(2 * CHUNK_SIZE + 5 + 3);
  const ofChunks = readAll.mock.contexts.filter((one) => (one as IDBObjectStore).name === "chunks");
  expect(ofChunks).toEqual([]);
});

test("a write that fails for another reason is told in plain words on both sides", async () => {
  const { receiving, sending } = await acceptWithBrokenDisk("DataError");
  await reaches(receiving, "failed");
  expect(receiving.snapshot.message).toMatch(/This device can’t store.*disk may be full/);
  await reaches(sending, "failed");
  expect(sending.snapshot.message).toMatch(/Pixel can’t store.*disk may be full/);
});

test("pieces the browser deleted while saving are told on both sides", async () => {
  const folder = new FakeFolder();
  folder.writeError = new DOMException("could not be read", "NotReadableError");
  const sending = await makeSending([file("a", "x")]);
  const { receiving } = await connect(sending);
  await receiving.accept(folder.handle);
  await reaches(receiving, "failed");
  expect(receiving.snapshot.message).toMatch(/This device can’t store/);
  await reaches(sending, "failed");
  expect(sending.snapshot.message).toMatch(/Pixel can’t store/);
});

test("the browser's own words are never shown", async () => {
  const folder = new FakeFolder();
  folder.writeError = new DOMException("An operation that depends on state", "InvalidStateError");
  const { receiving } = await connect(await makeSending([file("a", "x")]));
  await receiving.accept(folder.handle);
  await reaches(receiving, "failed");
  expect(receiving.snapshot.message).toMatch(/The browser could not finish/);
});

test("a folder that can no longer be written to", async () => {
  const folder = new FakeFolder();
  folder.writeError = new DOMException("", "NotAllowedError");
  const { receiving } = await connect(await makeSending([file("a", "x")]));
  await receiving.accept(folder.handle);
  await reaches(receiving, "failed");
  expect(receiving.snapshot.message).toMatch(/no longer allows/);
  expect(folder.files.size).toBe(0);
});

test("a file that disappears on the sender", async () => {
  const gone = file("a", "x");
  gone.file.slice = () => {
    throw new DOMException("", "NotReadableError");
  };
  const sending = await makeSending([gone]);
  const { receiving } = await connect(sending);
  await receiving.accept();
  await reaches(sending, "failed");
  expect(sending.snapshot.message).toMatch(/“a” can no longer be read/);
  await reaches(receiving, "cancelled");
});

test.each(["123", "12345678"])("a file that is %s by the time it is sent", async (content) => {
  const changed = file("a", "12345");
  const sending = await makeSending([changed]);
  const now = new Blob([content]);
  Object.defineProperty(changed.file, "size", { value: now.size });
  changed.file.slice = (from, to) => now.slice(from, to);
  const { receiving } = await connect(sending);
  await receiving.accept();
  await reaches(sending, "failed");
  expect(sending.snapshot.message).toMatch(/“a” can no longer be read/);
  expect(downloads).toEqual([]);
});

const frame = (index: number, chunk: number, size: number) =>
  encodeFrame(index, chunk, new Uint8Array(size));

test.each<[string, () => Promise<Uint8Array[]>]>([
  ["a file that is not in the list", async () => [await frame(7, 0, 3)]],
  ["a chunk beyond the end", async () => [await frame(0, 1, 3)]],
  ["a chunk that is too long", async () => [await frame(0, 0, 4)]],
  ["a chunk that is too short", async () => [await frame(0, 0, 2)]],
  ["the wrong order", async () => [await frame(1, 0, 3)]],
  ["the same chunk twice", async () => [await frame(0, 0, 3), await frame(0, 0, 3)]],
  ["garbage", async () => [new Uint8Array(1000).fill(255)]],
])("a hostile sender: %s", async (_, frames) => {
  const [link, strange] = FakeLink.pair();
  const stranger = new ControlStream(strange);
  const files = [1, 2].map((n) => ({ path: `${n}`, size: 3, modified: 0 }));
  const offer: Offer = {
    type: "offer",
    device: DEVICE,
    transfer: await fileListHash(files),
    label: "x",
    files,
  };
  const receiving = new Receiving(
    "r",
    peer,
    offer,
    store,
    () => () => {},
    null,
    () => {},
  );
  receiving.ask(new ControlStream(link));
  await receiving.accept();
  expect(await stranger.next()).toMatchObject({ type: "accept" });
  for (const bytes of await frames()) await strange.sendData(new Uint8Array(bytes));
  await reaches(receiving, "failed");
  expect(downloads).toEqual([]);
});

test.each([
  ["confirms more than was sent", { type: "stored", bytes: 1e9 }],
  ["asks for a chunk that does not exist", { type: "resend", file: 9, chunk: 0 }],
  ["tries a second check number", { type: "random", part: "2".repeat(32) }],
] as const)("a hostile receiver: %s", async (_, message) => {
  const [link, strange] = FakeLink.pair();
  const stranger = new ControlStream(strange);
  const sending = await makeSending([file("a", "hello")]);
  sending.attach(new ControlStream(link));
  await stranger.next();
  const reconnect = { tag: "0".repeat(32), secret: "0".repeat(32) };
  stranger.send({ type: "accept", missing: [[0, [0]]], reconnect });
  await reaches(sending, "active");
  stranger.send({ type: "random", part: "1".repeat(32) });
  stranger.send(message);
  await reaches(sending, "failed");
});

/** The same numbers for the same seed (mulberry32). */
function randomNumbers(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

// SEEDS=200 runs more of them.
test.each(Array.from({ length: Number(process.env.SEEDS ?? 10) }, (_, i) => i))(
  "random delays, pauses and drops still end with the right files (seed %i)",
  async (seed) => {
    const random = randomNumbers(seed);
    const below = (limit: number) => Math.floor(random() * limit);
    const delay = () => (random() < 0.8 ? 0 : below(6));
    const files = Array.from({ length: 1 + below(12) }, (_, i) =>
      file(`${i}`, noise(random() < 0.3 ? below(2.5 * CHUNK_SIZE) : below(3) * below(3000))),
    );
    for (const name of ["putChunks", "arrived", "putTransfer", "markSaved", "pieces"] as const) {
      const real = store[name].bind(store) as (...args: unknown[]) => Promise<unknown>;
      Object.assign(store, {
        [name]: async (...args: unknown[]) => {
          await pause(delay());
          const result = await real(...args);
          await pause(delay());
          return result;
        },
      });
    }

    const sending = await makeSending(files);
    let receiving: Receiving | undefined;
    const folder = random() < 0.5 ? new FakeFolder() : undefined;
    for (let drops = below(5); !sending.ended; drops--) {
      const { receiving: current, links } = await connect(sending, receiving);
      for (const link of links) link.delay = delay;
      if (!receiving) {
        receiving = current;
        await receiving.accept(folder?.handle);
      }
      const side = random() < 0.5 ? sending : receiving;
      if (random() < 0.5) pause(below(30)).then(() => side.pause());
      await until(() => ["active", "paused"].includes(sending.status) || sending.ended);
      const lost = pause(below(60)).then(() => drops > 0 && links[0].cut());
      const other = random() < 0.5 ? sending : receiving;
      await lost;
      await until(() => {
        other.resume();
        return sending.ended || sending.searchTag !== null;
      });
    }
    const receiver = receiving as Receiving;
    await reaches(receiver, "done");
    expect(sending.status).toBe("done");
    expect(sending.snapshot.transferred).toBe(sending.size);
    expect(receiver.snapshot.transferred).toBe(receiver.size);
    if (folder) {
      expect([...folder.files.keys()].sort()).toEqual(files.map(({ path }) => path).sort());
      for (const { path, file } of files) {
        expect(await same(folder.files.get(path), new Uint8Array(await file.arrayBuffer()))).toBe(
          true,
        );
      }
      return;
    }
    expect(downloads).toHaveLength(1);
    const whole = files.map(({ path, file }) => ({
      path,
      modified: file.lastModified,
      pieces: [file],
    }));
    const expected = files.length === 1 ? (files[0]?.file as File) : await zip(whole);
    expect(await same(downloads[0]?.content, new Uint8Array(await expected.arrayBuffer()))).toBe(
      true,
    );
  },
);
