export type AddressLink = { kind: "join" | "owner" | "pair" | "name"; secret: string };

/** Another computer has its own page, which does not know what this device is called. */
export const linkWithName = (address: string, name: string) =>
  `${address}/#name=${encodeURIComponent(name)}`;

/** A link that was cut off is passed on as it is, and then refused like one that is too old. */
function decoded(secret: string): string {
  try {
    return decodeURIComponent(secret);
  } catch {
    return secret;
  }
}

/** Takes the secret out of the address, so it is not left in history or shared by accident. */
export function takeAddressLink(): AddressLink | null {
  const match = /^#(join|owner|pair|name)=(.+)$/.exec(location.hash);
  if (!match?.[1] || !match[2]) return null;
  history.replaceState(null, "", location.pathname);
  return { kind: match[1] as AddressLink["kind"], secret: decoded(match[2]) };
}

/** The secret in a link to this page. Another server's page would know nothing of it. */
export function pairingLink(text: string, origin: string): string | null {
  const start = `${origin}/#pair=`;
  return text.startsWith(start) ? text.slice(start.length) : null;
}
