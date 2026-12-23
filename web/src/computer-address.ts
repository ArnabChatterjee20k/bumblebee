const DEFAULT_PORT = 7878;

/** The origin of a computer running bumblebee, or null when this is no plain web address. */
export function computerAddress(text: string): string | null {
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  // A single word is more likely a mistake than a computer.
  if (!hasScheme && !/[.:]|^localhost$/i.test(text)) return null;
  let url: URL;
  try {
    url = new URL(hasScheme ? text : `http://${text}`);
  } catch {
    return null;
  }
  const isWeb = url.protocol === "http:" || url.protocol === "https:";
  const isPlain =
    !url.username && !url.password && url.pathname === "/" && !url.search && !url.hash;
  if (!isWeb || !isPlain) return null;
  if (!hasScheme && !url.port) url.port = String(DEFAULT_PORT);
  return url.origin;
}
