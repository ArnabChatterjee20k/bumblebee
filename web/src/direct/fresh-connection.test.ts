import { afterEach, expect, test, vi } from "vitest";
import { freshConnection } from "./fresh-connection";

afterEach(() => vi.unstubAllGlobals());

const ANDROID = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/149.0.0.0 Mobile";
const DESKTOP_SITE = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/149.0.0.0";

test.each([ANDROID, DESKTOP_SITE])("%s connects from a frame of its own", (userAgent) => {
  const close = vi.fn();
  const frame = {
    remove: vi.fn(),
    contentWindow: {
      RTCPeerConnection: class {
        close = close;
      },
    },
  };
  vi.stubGlobal("navigator", { userAgent });
  vi.stubGlobal("document", { createElement: () => frame, body: { append: vi.fn() } });
  const connection = freshConnection();
  expect(connection).toBeInstanceOf(frame.contentWindow.RTCPeerConnection);
  expect(frame.remove).not.toHaveBeenCalled();
  connection.close();
  expect(close).toHaveBeenCalled();
  expect(frame.remove).toHaveBeenCalled();
});
