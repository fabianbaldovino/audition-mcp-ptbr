/** An error with a stable code that tools report to the client. */
export class AuditionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "AuditionError";
  }
}
