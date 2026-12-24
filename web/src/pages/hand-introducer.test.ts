import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { DirectTransfer } from "../direct";
import { HandIntroducer } from "./hand-introducer";
import type { HandLink } from "./hand-link";

/** One end of an open link. */
class FakeLink {
  other: FakeLink | undefined;
  isClosed = false;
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

function linked(): [FakeLink, FakeLink] {
  const [a, b] = [new FakeLink(), new FakeLink()];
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
  first[0].close();
  expect(phone.introducer.peers).toEqual([]);
  expect(phone.introducer.lost).toEqual(["Laptop"]);
  const transfer = { direction: "send", peer: { id: "hand-1", name: "Laptop" } } as DirectTransfer;
  expect(phone.introducer.explainLoss(transfer)).toContain("Connect the devices again");
  const second = linked();
  await Promise.all([add(phone.introducer, second[0]), add(laptop.introducer, second[1])]);
  expect(phone.introducer.lost).toEqual([]);
  expect(phone.introducer.peers[0]?.id).toBe("hand-1");
  expect(phone.introducer.explainLoss(transfer)).toContain("send the same files again");
  // Before the second connection is noticed as lost, a third one is made.
  const third = linked();
  await Promise.all([add(phone.introducer, third[0]), add(laptop.introducer, third[1])]);
  expect(phone.introducer.peers).toHaveLength(1);
  expect(second[0].isClosed).toBe(true);
  expect(phone.introducer.lost).toEqual([]);
});

test("a device that sends something else is disconnected", async () => {
  for (const text of ["", "null", "[]", '{"type":"hello","page":"1","name":"A"}', '{"type":"x"}']) {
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
