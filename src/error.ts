export type HyperbrowserService = "control" | "runtime";

/** Keep diagnostics useful without retaining query credentials or URL hosts. */
export const errorRequestPath = (target: string): string => {
  try {
    return new URL(target, "http://sdk.invalid").pathname;
  } catch {
    return target.split("?", 1)[0];
  }
};

export const networkErrorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error ? error.message || `${fallback} (${error.name || "Error"})` : fallback;

export interface HyperbrowserErrorOptions {
  statusCode?: number;
  code?: string;
  requestId?: string;
  retryable?: boolean;
  service?: HyperbrowserService;
  details?: unknown;
  cause?: unknown;
  method?: string;
  path?: string;
  retryAfterMs?: number;
}

export class HyperbrowserError extends Error {
  public readonly statusCode?: number;
  public readonly code?: string;
  public readonly requestId?: string;
  public readonly retryable: boolean;
  public readonly service?: HyperbrowserService;
  public readonly details?: unknown;
  public readonly cause?: unknown;
  public readonly method?: string;
  public readonly path?: string;
  /** How long the server asked to wait before the next attempt. */
  public readonly retryAfterMs?: number;

  constructor(message: string, options: number | HyperbrowserErrorOptions = {}) {
    super(`[Hyperbrowser]: ${message}`);
    this.name = "HyperbrowserError";

    const normalized = typeof options === "number" ? { statusCode: options } : options;

    this.statusCode = normalized.statusCode;
    this.code = normalized.code;
    this.requestId = normalized.requestId;
    this.retryable = normalized.retryable ?? false;
    this.service = normalized.service;
    this.details = normalized.details;
    this.cause = normalized.cause;
    this.method = normalized.method;
    this.path = normalized.path;
    this.retryAfterMs = normalized.retryAfterMs;
  }
}

/** @internal A request the SDK refuses to send because the API would reject it. */
export const invalidRequest = (message: string): HyperbrowserError =>
  new HyperbrowserError(message, { code: "invalid_request", retryable: false });

/** @internal The response body could not be read or decoded as JSON. */
export class ResponseDecodingError extends HyperbrowserError {}
