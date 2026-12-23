import { expect, test, vi } from "vitest";
import { OtherTabs } from "./other-tabs";

test("a tab knows what another one is sending, until that one closes", async () => {
  const sending = [{ transfer: "t1", paused: false }];
  const first = new OtherTabs(
    () => sending,
    () => {},
  );
  const changed = vi.fn();
  const second = new OtherTabs(() => [], changed);
  second.ask();
  await vi.waitFor(() => expect(second.find("t1")).toEqual(sending[0]));
  expect(second.find("t2")).toBeUndefined();
  expect(first.find("t1")).toBeUndefined();

  first.leave();
  await vi.waitFor(() => expect(second.find("t1")).toBeUndefined());
  expect(changed).toHaveBeenCalledTimes(2);
});
