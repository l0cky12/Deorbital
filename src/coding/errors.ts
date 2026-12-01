export type CodingJobErrorCode = "invalid" | "not_found" | "conflict";

/** An expected failure. Callers can show the message. */
export class CodingJobError extends Error {
  code: CodingJobErrorCode;
  constructor(code: CodingJobErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
