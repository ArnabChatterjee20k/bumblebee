import { expect, test } from "vitest";
import type { Recipient, ServerState, Transfer } from "./api";
import type { DirectTransfer } from "./direct";
import { waitingFiles } from "./incoming";

const device = (id: string, name: string, owner = false) => ({ id, name, owner, online: true });
const toMe: Recipient = { kind: "device", id: "me" };
const transfer = (id: string, more: Partial<Transfer> = {}) =>
  ({
    id,
    sender: "riya",
    recipient: toMe,
    label: id,
    complete: true,
    created: 1,
    ...more,
  }) as Transfer;
const state = (transfers: Transfer[], owner = false): ServerState => ({
  me: device("me", "My phone", owner),
  computer: "laptop",
  saveFolder: "Photos",
  devices: [device("me", "My phone", owner), device("riya", "Riya’s phone")],
  transfers,
  nearby: [],
  saveProblem: null,
});
const texts = (...args: Parameters<typeof waitingFiles>) =>
  waitingFiles(...args).map((w) => w.text);

test("files wait for the person when they are ready, newest first", () => {
  const transfers = [
    transfer("beach.mp4"),
    transfer("newer", { created: 2, sender: null, recipient: { kind: "everyone" } }),
    transfer("on its way", { complete: false }),
    transfer("mine", { sender: "me", recipient: { kind: "everyone" } }),
    transfer("downloaded"),
  ];
  expect(texts([], state(transfers), { downloaded: "downloaded" })).toEqual([
    "laptop sent you newer",
    "Riya’s phone sent you beach.mp4",
  ]);
});

test("nothing waits on the computer that is there already", () => {
  const transfers = [
    transfer("saved", { recipient: { kind: "computer" } }),
    transfer("offered", { sender: null, recipient: { kind: "everyone" } }),
  ];
  expect(texts([], state(transfers, true), {})).toEqual([]);
});

test("an offer keeps its place after it was accepted, but no longer asks", () => {
  const offer = (status: string, direction = "receive") =>
    ({ id: status, status, direction, label: "a.txt", peer: { name: "Anna" } }) as DirectTransfer;
  const offers = [offer("waiting"), offer("active"), offer("declined"), offer("waiting", "send")];
  expect(waitingFiles(offers, null, {})).toMatchObject([
    { asks: true, text: "Anna wants to send you a.txt" },
    { asks: false, text: "a.txt: Receiving. Keep this page open on both devices." },
  ]);
});

test("files that wait for an answer come before accepted ones", () => {
  const offer = (id: string, status: string) =>
    ({ id, status, direction: "receive", label: id, peer: { name: "Anna" } }) as DirectTransfer;
  const offers = [offer("done", "done"), offer("running", "active"), offer("old", "waiting")];
  const keys = waitingFiles(offers, state([transfer("ready")]), {}).map(({ key }) => key);
  expect(keys).toEqual(["old", "ready", "done", "running"]);
});
