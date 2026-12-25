const NAME = "bumblebee-version";

const versionIn = (page: Document) =>
  page.querySelector<HTMLMetaElement>(`meta[name="${NAME}"]`)?.content || null;

/**
 * Only on GitHub Pages, where every change is published at once. It is in the page itself, so that
 * the rest of the build doesn't depend on it.
 */
export const pageVersion = () => versionIn(document);

/** Asks the address of this page, and nobody else. */
export async function isOutdated(): Promise<boolean> {
  const here = pageVersion();
  if (!here) return false;
  try {
    const response = await fetch(import.meta.env.BASE_URL, { cache: "no-store" });
    if (!response.ok) return false;
    const page = new DOMParser().parseFromString(await response.text(), "text/html");
    const published = versionIn(page);
    return published !== null && published !== here;
  } catch {
    return false; // a hotspot without internet, for example
  }
}
