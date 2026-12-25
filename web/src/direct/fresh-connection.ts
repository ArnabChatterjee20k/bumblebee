/**
 * A connection that knows the networks of this moment. Chrome on Android looks for them when a page
 * makes its first connection, and again only when its way to the internet changes. It never hears of
 * a hotspot that was turned on later. For an empty frame it looks again.
 */
export function freshConnection(): RTCPeerConnection {
  // Only Chrome and its relatives have this. Their name leaves out Android with "Desktop site" on.
  if (!("connection" in navigator)) return new RTCPeerConnection();
  const frame = document.createElement("iframe");
  frame.hidden = true;
  document.body.append(frame);
  const inFrame = frame.contentWindow as unknown as typeof globalThis;
  const connection = new inFrame.RTCPeerConnection();
  // The connection ends when its frame is gone.
  const { close } = connection;
  connection.close = () => {
    close.call(connection);
    frame.remove();
  };
  return connection;
}
