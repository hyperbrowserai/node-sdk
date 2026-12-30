import { HyperbrowserError } from "./error";

export const RETRYABLE_STATUS_CODES = new Set([429, 502, 503, 504]);
export const GET_RETRY_MAX_ATTEMPTS = 3;
export const GET_RETRY_INITIAL_DELAY_MS = 250;
export const GET_RETRY_MAX_DELAY_MS = 1_000;

const RETRYABLE_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
]);

export const isRetryableNetworkError = (error: unknown): boolean => {
  if (!(error instanceof Error)) {
    return false;
  }

  const networkError = error as Error & { code?: string; type?: string };
  return (
    networkError.name === "AbortError" ||
    networkError.type === "request-timeout" ||
    (networkError.code ? RETRYABLE_NETWORK_CODES.has(networkError.code) : false)
  );
};

export const shouldRetryGet = (
  method: string,
  error: HyperbrowserError,
  failedAttempt: number
): boolean =>
  method.toUpperCase() === "GET" && error.retryable && failedAttempt < GET_RETRY_MAX_ATTEMPTS;

/** Exponential backoff with jitter, capped at one second. */
export const getRetryDelayMs = (failedAttempt: number): number => {
  const maximumDelay = Math.min(
    GET_RETRY_INITIAL_DELAY_MS * 2 ** (failedAttempt - 1),
    GET_RETRY_MAX_DELAY_MS
  );
  return maximumDelay / 2 + Math.random() * (maximumDelay / 2);
};

/** A `Retry-After` header in seconds, at most one minute. */
export const parseRetryAfterMs = (header: string | null | undefined): number | undefined => {
  const seconds = Number(header?.trim() || NaN);
  return seconds > 0 ? Math.min(seconds, 60) * 1000 : undefined;
};

export const DEFAULT_CREATE_WAIT_MS = 3 * 60_000;
/** The first sandbox on a new worker starts slowest. Giving up early loses its ID. */
export const WAITED_CREATE_TIMEOUT_MS = 2 * 60_000;

/**
 * How long to wait before creating again, if the API refused because no worker
 * has room yet. It sends both `retryable` and `Retry-After` only when it created
 * nothing. The 429 of the session limit has neither.
 */
export const getWorkerWaitMs = (error: unknown): number | undefined => {
  if (!(error instanceof HyperbrowserError) || error.statusCode !== 429) return undefined;
  const { retryable } = (error.details ?? {}) as { retryable?: unknown };
  if (retryable !== true || error.retryAfterMs === undefined) return undefined;
  // Never sooner than asked, and spread clients that were refused together.
  return error.retryAfterMs * (1 + Math.random() / 4);
};

export const retryDelay = (
  ms: number,
  signal?: {
    readonly aborted: boolean;
    addEventListener: AbortSignal["addEventListener"];
    removeEventListener: AbortSignal["removeEventListener"];
  }
): Promise<void> =>
  new Promise((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      reject(
        new HyperbrowserError("Request canceled", { code: "request_aborted", service: "control" })
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", aborted);
      resolve();
    }, ms);
    if (signal?.aborted) aborted();
    else signal?.addEventListener("abort", aborted, { once: true });
  });
