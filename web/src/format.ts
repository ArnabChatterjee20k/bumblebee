const UNITS = ["B", "KB", "MB", "GB", "TB"];

/** Decimal units, as phones and most file managers show them. */
export function formatSize(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 999.5 && unit < UNITS.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${value >= 99.5 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${UNITS[unit]}`;
}

export function formatTimeLeft(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.ceil(seconds))} s left`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) return `${minutes} min left`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min left`;
}

export const formatFiles = (count: number) =>
  count === 1 ? "1 file" : `${count.toLocaleString()} files`;

/** Never says 100% before everything has arrived. */
export const percent = (done: number, size: number) =>
  size === 0 ? 0 : Math.min(done < size ? 99 : 100, Math.floor((done / size) * 100));
