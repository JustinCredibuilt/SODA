export type ErrorCode =
  | "VALIDATION"
  | "NOT_FOUND"
  | "FORBIDDEN"
  | "UNAUTHENTICATED"
  | "CONFLICT"
  | "UNAVAILABLE"
  | "INTERNAL";

/** Error type shared by every front door (HTTP, CLI, MCP). Each maps `code` to its own status. */
export class SodaError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "SodaError";
    this.code = code;
    this.details = details;
  }

  static notFound(what: string): SodaError {
    return new SodaError("NOT_FOUND", `${what} not found`);
  }

  static forbidden(message = "You don't have permission to do that"): SodaError {
    return new SodaError("FORBIDDEN", message);
  }

  static unavailable(message: string): SodaError {
    return new SodaError("UNAVAILABLE", message);
  }

  static conflict(message: string): SodaError {
    return new SodaError("CONFLICT", message);
  }
}

export const httpStatusFor: Record<ErrorCode, number> = {
  VALIDATION: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  UNAVAILABLE: 503,
  INTERNAL: 500,
};
