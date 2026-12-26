import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { hashText } from "../chunk";
import type { DirectTransfer } from "../direct";
import { listTargets, mark } from "../targets";
import { HandIntroducer } from "./hand-introducer";
import type { HandLink } from "./hand-link";

/** One end of an open link. */
class FakeLink {
  other: FakeLink | undefined;
  isClosed = false;
  /** Different for every connection, and the same at both ends. */
  binding = "";
  onMessage: (text: string) => void = () => {};
  onClose: () => void = () => {};

  send(text: string): void {
    if (!this.isClosed) setImmediate(() => this.other?.onMessage(text));
  }

  close(): void {
    if (this.isClosed) return;
    this.isClosed = true;
    this.onClose();
    this.other?.close();
  }
}

let connections = 0;

function linked(): [FakeLink, FakeLink] {
  const [a, b] = [new FakeLink(), new FakeLink()];
  a.binding = b.binding = `connection ${++connections}`;
  a.other = b;
  b.other = a;
  return [a, b];
}

function make(name: string) {
  const signals: [string, unknown][] = [];
  const device = { name };
  const introducer = new HandIntroducer({
    greeting: () => ({ name: device.name, rooms: ["a secret of this browser"] }),
    onChange: () => {},
    onSignal: (from, data) => signals.push([from, data]),
  });
  return { introducer, signals, device };
}

/** From here on, pages are tabs of this browser. */
function useBrowser(kept: Map<string, string>): void {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, text: string) => kept.set(key, text),
  });
}

const add = (introducer: HandIntroducer, link: FakeLink) =>
  introducer.add(link as unknown as HandLink);

beforeEach(() => {
  vi.stubGlobal("addEventListener", () => {});
  vi.stubGlobal("removeEventListener", () => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Everything said has been heard, such as the ticket for a new device. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 50));

test("devices learn each other's names, and pass signals on", async () => {
  const [phone, laptop] = [make("Phone"), make("Laptop")];
  const [a, b] = linked();
  const sent = vi.spyOn(a, "send");
  const names = await Promise.all([add(phone.introducer, a), add(laptop.introducer, b)]);
  expect(names.map(({ name }) => name)).toEqual(["Laptop", "Phone"]);
  phone.introducer.signal(phone.introducer.peers[0]?.id ?? "", { wants: "files" });
  await vi.waitFor(() =>
    expect(laptop.signals).toEqual([[laptop.introducer.peers[0]?.id, { wants: "files" }]]),
  );
  expect(sent.mock.calls.join()).not.toContain("secret");
});

test("a new name arrives, and is only text of a normal length", async () => {
  const [phone, laptop] = [make("Phone"), make("Laptop")];
  const [a, b] = linked();
  await Promise.all([add(phone.introducer, a), add(laptop.introducer, b)]);
  laptop.device.name = `\u0007<b>${"x".repeat(100)}`;
  laptop.introducer.greet();
  await vi.waitFor(() => expect(phone.introducer.peers[0]?.name).toBe(`<b>${"x".repeat(37)}`));
});

test("a lost device is named until it is connected again, in the place it had", async () => {
  const [phone, laptop] = [make("Phone"), make("Laptop")];
  const first = linked();
  await Promise.all([add(phone.introducer, first[0]), add(laptop.introducer, first[1])]);
  await settled();
  const laptopId = phone.introducer.peers[0]?.id ?? "";
  first[0].close();
  expect(phone.introducer.peers).toEqual([]);
  expect(phone.introducer.lost).toEqual(["Laptop"]);
  const transfer = { direction: "send", peer: { id: laptopId, name: "Laptop" } } as DirectTransfer;
  expect(phone.introducer.explainLoss(transfer)).toContain("Connect the devices again");
  const second = linked();
  await Promise.all([add(phone.introducer, second[0]), add(laptop.introducer, second[1])]);
  expect(phone.introducer.lost).toEqual([]);
  expect(phone.introducer.peers[0]?.id).toBe(laptopId);
  expect(phone.introducer.explainLoss(transfer)).toContain("send the same files again");
  // Before the second connection is noticed as lost, a third one is made.
  const third = linked();
  await Promise.all([add(phone.introducer, third[0]), add(laptop.introducer, third[1])]);
  expect(phone.introducer.peers).toHaveLength(1);
  expect(second[0].isClosed).toBe(true);
  expect(phone.introducer.lost).toEqual([]);
});

/** Connects to a page, writes down what it says, and says anything. */
async function impostor(introducer: HandIntroducer) {
  const [theirs, own] = linked();
  const heard: string[] = [];
  own.onMessage = (text) => heard.push(text);
  const adding = add(introducer, theirs);
  await vi.waitFor(() => expect(heard).toHaveLength(1));
  return { heard, adding, binding: own.binding, say: (text: string) => own.send(text) };
}

test("a device can't take the place of another one with what that one told it", async () => {
  const [phone, laptop] = [make("Phone"), make("Laptop")];
  const connect = () => {
    const [a, b] = linked();
    return Promise.all([add(phone.introducer, a), add(laptop.introducer, b)]);
  };
  const [chosen] = await connect();
  await settled();

  // The laptop is connected to the impostor too, so that one has all that the laptop says.
  const nearLaptop = await impostor(laptop.introducer);
  expect(JSON.parse(nearLaptop.heard[0] ?? "").proofs).toHaveLength(1);
  nearLaptop.say(nearLaptop.heard[0] ?? "");
  await nearLaptop.adding;
  const nearPhone = await impostor(phone.introducer);
  nearPhone.say(JSON.stringify({ ...JSON.parse(nearPhone.heard[0] ?? ""), name: "Guest" }));
  const guest = await nearPhone.adding;
  expect(guest.id).not.toBe(chosen.id);

  const stolen = [...nearLaptop.heard, ...nearPhone.heard];
  const isLaptopThere = async () => {
    const { peers } = phone.introducer;
    expect(peers.filter(({ id }) => id === chosen.id).map(({ name }) => name)).toEqual(["Laptop"]);
    expect(new Set(peers.map(({ id }) => id)).size).toBe(peers.length);
  };
  // On the open connection, while the laptop is there.
  for (const text of stolen) nearPhone.say(text);
  await settled();
  await isLaptopThere();
  expect(phone.introducer.peers.map(({ id }) => id)).toEqual([chosen.id, guest.id]);

  // On a new one, after the laptop has gone.
  laptop.introducer.disconnect();
  await settled();
  const later = await impostor(phone.introducer);
  for (const text of stolen) later.say(text);
  await later.adding;
  await settled();
  expect(phone.introducer.peers.map(({ id }) => id)).not.toContain(chosen.id);
});

test("a device can't share a place by passing its ticket on as its own", async () => {
  const [phone, pixel] = [make("Phone"), make("Pixel")];
  const hello = (name: string, proofs: string[] = []) =>
    JSON.stringify({ type: "hello", name, computer: false, proofs });

  const nearPhone = await impostor(phone.introducer);
  nearPhone.say(hello("Other"));
  const other = await nearPhone.adding;
  await settled();
  const given = nearPhone.heard.find((text) => text.includes('"ticket"')) ?? "";
  const nearPixel = await impostor(pixel.introducer);
  nearPixel.say(hello("Other"));
  await nearPixel.adding;
  nearPixel.say(given);
  await settled();

  const [a, b] = linked();
  const [chosen] = await Promise.all([add(phone.introducer, a), add(pixel.introducer, b)]);
  await settled();
  expect(chosen.id).not.toBe(other.id);

  // It comes back with all that it can make of its ticket, and the name of the chosen one.
  const { ticket } = JSON.parse(given);
  const later = await impostor(phone.introducer);
  const prove = (secret: string, binding: string) => hashText(`${secret}:returns:${binding}`);
  const secrets = [
    ticket,
    await prove(ticket, nearPhone.binding),
    await prove(ticket, nearPixel.binding),
  ];
  later.say(hello("Pixel", await Promise.all(secrets.map((one) => prove(one, later.binding)))));
  expect((await later.adding).id).toBe(other.id);
  expect(a.isClosed).toBe(false);
  expect(phone.introducer.peers.map(({ id }) => id).sort()).toEqual([chosen.id, other.id].sort());
});

test("after a reload a device is a new one", async () => {
  const phone = make("Phone");
  const ids = [];
  for (const laptop of [make("Laptop"), make("Laptop")]) {
    const [a, b] = linked();
    const [peer] = await Promise.all([add(phone.introducer, a), add(laptop.introducer, b)]);
    ids.push(peer.id);
    a.close();
  }
  expect(ids[0]).not.toBe(ids[1]);
});

test("a device that sends something else is disconnected", async () => {
  for (const text of ["", "null", "[]", '{"type":"hello","name":"A"}', '{"type":"x"}']) {
    const { introducer } = make("Phone");
    const [a, b] = linked();
    const adding = add(introducer, a);
    b.send(text);
    await expect(adding).rejects.toThrow("left");
    expect(introducer.peers).toEqual([]);
    expect(introducer.lost).toEqual([]);
  }
});

test("nothing is passed on before a device said who it is, and it can't wait forever", async () => {
  vi.useFakeTimers();
  const { introducer, signals } = make("Phone");
  const [a] = linked();
  const adding = expect(add(introducer, a)).rejects.toThrow("left");
  a.onMessage('{"type":"signal","data":{}}');
  expect(signals).toEqual([]);
  vi.advanceTimersByTime(10_000);
  await adding;
  expect(a.isClosed).toBe(true);
});

/** Two connected devices. `stop` is what a phone does with a page that is out of sight. */
async function connected() {
  const [phone, laptop] = [make("Phone"), make("Laptop")];
  const [a, b] = linked();
  await Promise.all([add(phone.introducer, a), add(laptop.introducer, b)]);
  await settled();
  const stop = () => {
    b.onMessage = () => {};
  };
  return { phone, laptop, a, b, stop, id: phone.introducer.peers[0]?.id ?? "" };
}

test("a device whose page runs says that it is there, any number of times", async () => {
  const { phone, id } = await connected();
  const asked = [phone.introducer.isThere(id), phone.introducer.isThere(id)];
  expect(await Promise.all(asked)).toEqual([true, true]);
  expect(await phone.introducer.isThere(id)).toBe(true);
  expect(phone.introducer.peers).toHaveLength(1);
});

test("a device whose page is stopped is forgotten soon", async () => {
  const { phone, laptop, stop, id } = await connected();
  stop();
  vi.useFakeTimers();
  const answer = phone.introducer.isThere(id);
  await vi.advanceTimersByTimeAsync(4900);
  expect(phone.introducer.peers).toHaveLength(1); // it may only be busy
  await vi.advanceTimersByTimeAsync(100);
  expect(await answer).toBe(false);
  expect(phone.introducer.peers).toEqual([]);
  expect(phone.introducer.lost).toEqual(["Laptop"]);
  expect(laptop.introducer.peers).toEqual([]);
  expect(await phone.introducer.isThere(id)).toBe(false);
});

test("a page of an earlier version is not asked, because it doesn't answer", async () => {
  const phone = make("Phone");
  const [a, b] = linked();
  const adding = add(phone.introducer, a);
  b.send(JSON.stringify({ type: "hello", name: "Old", computer: false, proofs: [] }));
  const { id } = await adding;
  expect(await phone.introducer.isThere(id)).toBe(true);
  expect(phone.introducer.peers).toHaveLength(1);
});

/** The laptop sends. The other one is a phone, whose camera app opens every code in a new tab. */
async function connectIn(browser: Map<string, string>, laptop: ReturnType<typeof make>) {
  useBrowser(browser);
  const tab = make("Phone");
  const [a, b] = linked();
  const [peer] = await Promise.all([add(laptop.introducer, a), add(tab.introducer, b)]);
  await settled();
  return { id: peer.id, tab };
}

test("a new tab of the same browser is the same device, another browser is not", async () => {
  const laptop = make("Laptop");
  const browser = new Map<string, string>();
  const { id } = await connectIn(browser, laptop);
  expect((await connectIn(new Map(), laptop)).id).not.toBe(id);
  expect((await connectIn(browser, laptop)).id).toBe(id);
  expect(laptop.introducer.peers).toHaveLength(2);
});

test("a new tab is a new device after a day, or while another tab has a transfer", async () => {
  const laptop = make("Laptop");
  const browser = new Map<string, string>();
  const { id } = await connectIn(browser, laptop);

  const held = [{ name: "bumblebee.transfer" }];
  vi.stubGlobal("navigator", { userAgent: "", locks: { query: async () => ({ held }) } });
  browser.set("bumblebee.connected", String(Date.now()));
  const second = await connectIn(browser, laptop);
  expect(second.id).not.toBe(id);
  expect(laptop.introducer.peers).toHaveLength(2);
  held.pop();

  // It keeps its own place, although it could now prove that it is the first one too.
  const [a, b] = linked();
  await Promise.all([add(laptop.introducer, a), add(second.tab.introducer, b)]);
  expect(laptop.introducer.peers.map((peer) => peer.id).sort()).toEqual([id, second.id].sort());

  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 25 * 60 * 60_000);
  expect([id, second.id]).not.toContain((await connectIn(browser, laptop)).id);
  vi.restoreAllMocks();
});

test("what is kept in the browser can be anything", async () => {
  const laptop = make("Laptop");
  for (const kept of ["{", "null", "7", '[null,7,["x"],[1,2],[{},"y"]]'])
    await connectIn(new Map([["bumblebee.secrets", kept]]), laptop);
  expect(laptop.introducer.peers).toHaveLength(4);
});

async function connectTo(laptop: ReturnType<typeof make>, name: string) {
  const phone = make(name);
  const again = async () => {
    const [a, b] = linked();
    const [peer] = await Promise.all([add(laptop.introducer, a), add(phone.introducer, b)]);
    await settled();
    return { peer, end: () => a.close() };
  };
  return { phone, again, ...(await again()) };
}

const namesAt = (laptop: ReturnType<typeof make>) =>
  listTargets(
    null,
    laptop.introducer.peers.map((peer) => ({ ...peer, paired: false })),
  ).map(({ name }) => name);

test("devices of the same name get different marks, and hear their own", async () => {
  const laptop = make("Laptop");
  const first = await connectTo(laptop, "Phone");
  const other = await connectTo(laptop, "Tablet");
  expect(first.phone.introducer.ownMarks).toEqual([]);
  expect(namesAt(laptop)).toEqual(["Phone", "Tablet"]);
  const second = await connectTo(laptop, "Phone");
  const marks = [first, second].map(({ phone }) => phone.introducer.ownMarks[0]?.mark);
  expect(new Set(marks).size).toBe(2);
  expect(namesAt(laptop)).toEqual([`Phone ${marks[0]}`, "Tablet", `Phone ${marks[1]}`]);
  expect(other.phone.introducer.ownMarks).toEqual([]);

  // The person may have chosen by it, so it stays when the other one leaves or gets a new name.
  laptop.introducer.greet();
  await laptop.introducer.isThere(first.peer.id);
  second.phone.device.name = "Riya";
  second.phone.introducer.greet();
  await settled();
  expect(first.phone.introducer.ownMarks).toEqual([{ at: "Laptop", mark: marks[0] }]);
  expect(second.phone.introducer.ownMarks).toEqual([]);
  second.end();
  expect(namesAt(laptop)).toEqual([`Phone ${marks[0]}`, "Tablet"]);
  expect(laptop.introducer.lost).toEqual(["Riya"]);
});

test("only a device that came after another was lost could be that one", async () => {
  const laptop = make("Laptop");
  const couldBe = (id: string) =>
    laptop.introducer.peers.find((peer) => peer.id === id)?.couldBe ?? null;
  const lost = await connectTo(laptop, "Phone");
  const always = await connectTo(laptop, "Phone");
  lost.end();
  expect(laptop.introducer.lost).toEqual([`Phone ${mark(lost.peer.id)}`]);
  // It says something, which is no news about the other one.
  await laptop.introducer.isThere(always.peer.id);
  await settled();
  expect(laptop.introducer.lost).toHaveLength(1);
  expect(couldBe(always.peer.id)).toEqual([]);
  const transfer = { direction: "send", peer: { ...lost.peer } } as unknown as DirectTransfer;
  expect(laptop.introducer.explainLoss(transfer)).toContain(
    `The connection to Phone ${mark(lost.peer.id)} ended`,
  );

  const later = await connectTo(laptop, "Phone");
  expect(couldBe(later.peer.id)).toEqual([lost.peer.id]);
  expect(laptop.introducer.lost).toEqual([]);
  // Now they are here together.
  await lost.again();
  expect(couldBe(later.peer.id)).toEqual([]);
  expect(couldBe(lost.peer.id)).toEqual([]);
});

test("a loss that the person has read about is no news until it happens again", async () => {
  const laptop = make("Laptop");
  const { introducer } = laptop;
  const phone = await connectTo(laptop, "Phone");
  const tablet = await connectTo(laptop, "Tablet");
  expect(introducer.newlyLost).toEqual([]);
  phone.end();
  expect(introducer.newlyLost).toEqual(["Phone"]);
  introducer.confirmLost();
  expect(introducer.newlyLost).toEqual([]);
  expect(introducer.hasLeft(phone.peer.id)).toBe(true);
  tablet.end();
  expect(introducer.newlyLost).toEqual(["Tablet"]);
  expect(introducer.lost).toEqual(["Phone", "Tablet"]);
  introducer.confirmLost();
  const back = await phone.again();
  expect(introducer.hasLeft(phone.peer.id)).toBe(false);
  back.end();
  expect(introducer.newlyLost).toEqual(["Phone"]);
});

test("a mark is made again when another device here has it", async () => {
  const laptop = make("Laptop");
  let calls = 0;
  const real = crypto.getRandomValues.bind(crypto);
  // Each device takes a ticket and an id. All ids are the same until the tenth.
  vi.spyOn(crypto, "getRandomValues").mockImplementation((bytes) => {
    real(bytes);
    if (++calls < 10) (bytes as unknown as Uint8Array).fill(7);
    return bytes;
  });
  for (const name of ["Phone", "Phone"]) {
    const [a, b] = linked();
    await Promise.all([add(laptop.introducer, a), add(make(name).introducer, b)]);
  }
  vi.restoreAllMocks();
  expect(new Set(laptop.introducer.peers.map(({ id }) => mark(id))).size).toBe(2);
});
