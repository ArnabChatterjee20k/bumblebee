/**
 * Connections live in empty frames, and `instanceof` is false for the errors that come from there.
 * These names stay the same, also for classes that extend Error.
 */
const nameOf = (error: unknown) => Object.prototype.toString.call(error);

/** Made by the browser, with a text that is not for people. */
export const isBrowserError = (error: unknown): error is DOMException =>
  nameOf(error) === "[object DOMException]";

export const isError = (error: unknown): error is Error =>
  nameOf(error) === "[object Error]" || isBrowserError(error);
