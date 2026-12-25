import { afterEach, expect, test, vi } from "vitest";
import { freshConnection } from "./fresh-connection";

afterEach(() => vi.unstubAllGlobals());

test("Chrome connects from a frame of its own, whatever name it gives", () => {
  const close = vi.fn();
  const frame = {
    remove: vi.fn(),
    contentWindow: {
      RTCPeerConnection: class {
        close = close;
      },
    },
  };
  vi.stubGlobal("navigator", { connection: {}, userAgent: "X11; Linux x86_64" });
  vi.stubGlobal("document", { createElement: () => frame, body: { append: vi.fn() } });
  const connection = freshConnection();
  expect(connection).toBeInstanceOf(frame.contentWindow.RTCPeerConnection);
  expect(frame.remove).not.toHaveBeenCalled();
  connection.close();
  expect(close).toHaveBeenCalled();
  expect(frame.remove).toHaveBeenCalled();
});

test("other browsers need no frame", () => {
  vi.stubGlobal("navigator", { userAgent: "Firefox" });
  vi.stubGlobal("RTCPeerConnection", class {});
  expect(freshConnection()).toBeInstanceOf(RTCPeerConnection);
});
