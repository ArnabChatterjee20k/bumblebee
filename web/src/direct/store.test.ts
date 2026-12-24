import "fake-indexeddb/auto";
import { afterEach, expect, test, vi } from "vitest";
import { StorageError, Store } from "./store";

let databases = 0;
const newStore = () => new Store(`store${++databases}`);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("one failed start of the storage is not for ever, and is told in plain words", async () => {
  const store = newStore();
  vi.spyOn(indexedDB, "open").mockImplementationOnce(() => {
    const request = {
      error: new DOMException("Internal error.", "UnknownError"),
    } as IDBOpenDBRequest;
    queueMicrotask(() => request.onerror?.(new Event("error")));
    return request;
  });
  const createElement = () => ({ contentWindow: { indexedDB } });
  vi.stubGlobal("document", { createElement, body: { append: () => {} } });
  await expect(store.rooms()).rejects.toThrow(/can’t store anything/);
  expect(await store.rooms()).toEqual([]);
});

test("goes on after the browser closed the database", async () => {
  const store = newStore();
  const open = vi.spyOn(indexedDB, "open");
  await store.setSetting("name", "Bee");
  const close = () => open.mock.results.at(-1)?.value.result.close();
  close();
  expect(await store.setting("name")).toBe("Bee");
  close();
  await Promise.all([store.setSetting("name", "Bumble"), store.setSetting("other", "x")]);
  expect(await store.setting("name")).toBe("Bumble");
  expect(open).toHaveBeenCalledTimes(3);
});

test("only a certain lack of space is called one", async () => {
  const store = newStore();
  const put = vi.spyOn(IDBObjectStore.prototype, "put");
  const failWith = (name: string) =>
    put.mockImplementationOnce(() => {
      throw new DOMException("Failed to write blobs (IOError)", name);
    });
  failWith("DataError"); // what Chrome 153 says when the disk is full
  await expect(store.setSetting("a", "b")).rejects.toBeInstanceOf(StorageError);
  failWith("QuotaExceededError");
  await expect(store.setSetting("a", "b")).rejects.toMatchObject({ name: "QuotaExceededError" });
});
