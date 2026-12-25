/**
 * Connections live in empty frames, and `instanceof` is false for the errors that come from there.
 * Those are known by their kind.
 */
const kindOf = (error: unknown) => Object.prototype.toString.call(error);

/** Made by the browser, with a text that is not for people. */
export const isBrowserError = (error: unknown): error is DOMException =>
  error instanceof DOMException ||
  /^\[object (DOMException|QuotaExceededError|RTCError)\]$/.test(kindOf(error));

export const isError = (error: unknown): error is Error =>
  error instanceof Error || kindOf(error) === "[object Error]" || isBrowserError(error);
