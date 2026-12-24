/** Rejects when the work takes longer than these milliseconds. */
export async function within<T>(time: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("There was no answer in time.")), time);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
