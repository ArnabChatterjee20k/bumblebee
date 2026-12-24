import { expect, test } from "vitest";
import { agreeOnNumber, CheckNumber } from "./check-number";
import { ControlStream } from "./link";
import type { Offer } from "./messages";
import { FakeLink } from "./testing";

const offer: Offer = { type: "offer", device: "", transfer: "", label: "", files: [] };

function connected() {
  const [one, two] = FakeLink.pair();
  const sender = new ControlStream(one);
  return { sender, receiver: new ControlStream(two), number: new CheckNumber(sender) };
}

async function partFrom(control: ControlStream): Promise<string> {
  const message = await control.next();
  if (message?.type !== "random") throw new Error("no part");
  return message.part;
}

test("both sides get the same number, and another one on every connection", async () => {
  const numbers = new Set<string | null>();
  for (let i = 0; i < 5; i++) {
    const { sender, receiver, number } = connected();
    const agreed = agreeOnNumber(receiver, { ...offer, commitment: await number.commitment });
    const shown = await number.finish(await partFrom(sender));
    expect(shown).toMatch(/^\d{6}$/);
    expect(await agreed).toBe(shown);
    numbers.add(shown);
  }
  expect(numbers.size).toBeGreaterThan(1);
});

test("a sender that changes its part after it saw the other one is refused", async () => {
  const { sender, receiver, number } = connected();
  const agreed = agreeOnNumber(receiver, { ...offer, commitment: await number.commitment });
  await partFrom(sender);
  sender.send({ type: "random", part: "0".repeat(32) });
  await expect(agreed).rejects.toThrow(/unexpected/);
});

test("a receiver has only one try", async () => {
  const { number } = connected();
  await number.finish("1".repeat(32));
  expect(() => number.finish("2".repeat(32))).toThrow(/unexpected/);
});

test("a page of an earlier version gets no number", async () => {
  expect(await agreeOnNumber(connected().receiver, offer)).toBe(null);
});
