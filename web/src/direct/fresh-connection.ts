/**
 * A connection that knows the networks of this moment. Chrome on Android looks for them when a page
 * makes its first connection, and again only when its way to the internet changes. It never hears of
 * a hotspot that was turned on later. For an empty frame it looks again.
 */
export function freshConnection(): RTCPeerConnection {
  // So say all browsers that are made from Chrome. "Desktop site" only changes the user agent.
  if (navigator.vendor !== "Google Inc.") return new RTCPeerConnection();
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

/**
 * Offers or answers. Left to do both steps at once, Chrome sometimes takes its description before
 * the certificate that belongs to it is ready, and fails. Trying again on the same connection fails
 * too.
 */
export async function describeSelf(connection: RTCPeerConnection): Promise<void> {
  const isAnswer = connection.signalingState === "have-remote-offer";
  const description = await (isAnswer ? connection.createAnswer() : connection.createOffer());
  await connection.setLocalDescription(description);
}
