export type AddressLink = { kind: "join" | "owner" | "pair"; secret: string };

/** Takes the secret out of the address, so it is not left in history or shared by accident. */
export function takeAddressLink(): AddressLink | null {
  const match = /^#(join|owner|pair)=(.+)$/.exec(location.hash);
  if (!match?.[1] || !match[2]) return null;
  history.replaceState(null, "", location.pathname);
  return { kind: match[1] as AddressLink["kind"], secret: decodeURIComponent(match[2]) };
}
