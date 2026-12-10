/**
 * Machine-readable error codes. Branch on `error.code` rather than parsing
 * messages — useful for programmatic recovery (including by LLM agents).
 */
export type ErrorCode = 'BQL' | 'CONNECTION' | 'TIMEOUT';

/** Raised when the BrowserQL server returns GraphQL errors. */
export class BrowserQLError extends Error {
  public readonly code: ErrorCode = 'BQL';
  public readonly errors: Array<{ message: string }>;

  constructor(errors: Array<{ message: string }>) {
    const message = errors.map((e) => e.message).join('; ');
    super(message);
    this.name = 'BrowserQLError';
    this.errors = errors;
  }
}

/** Raised when the WebSocket connection fails, drops, or is unavailable. */
export class ConnectionError extends Error {
  public readonly code: ErrorCode = 'CONNECTION';
  /** WebSocket close status code, when available. */
  public readonly closeCode?: number;
  /** WebSocket close reason, when a close code is available. Browserless
   * closes with code `1013` and reason `Request has timed out` when the
   * session time limit expires. */
  public readonly closeReason?: string;

  constructor(message: string, close?: { code: number; reason: string }) {
    super(message);
    this.name = 'ConnectionError';
    this.closeCode = close?.code;
    this.closeReason = close?.reason;
  }
}

/** Raised when an operation exceeds its timeout. */
export class TimeoutError extends Error {
  public readonly code: ErrorCode = 'TIMEOUT';
  /** The operation that timed out (truncated GraphQL query), when known. */
  public readonly operation?: string;
  /** The timeout that was exceeded, in milliseconds, when known. */
  public readonly timeoutMs?: number;

  constructor(
    message: string,
    context?: { operation?: string; timeoutMs?: number },
  ) {
    super(message);
    this.name = 'TimeoutError';
    this.operation = context?.operation;
    this.timeoutMs = context?.timeoutMs;
  }
}
