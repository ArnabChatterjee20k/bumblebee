/**
 * What is new in the list goes to the top, and everything else stays where it was. The first time,
 * the times decide.
 */
export function newestFirst(before: string[], items: { key: string; created: number }[]): string[] {
  const present = new Set(items.map(({ key }) => key));
  const known = new Set(before);
  const fresh = items.filter(({ key }) => !known.has(key)).sort((a, b) => b.created - a.created);
  return [...fresh.map(({ key }) => key), ...before.filter((key) => present.has(key))];
}
