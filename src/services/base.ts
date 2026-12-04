import { HeadersInit, RequestInit, Response } from "node-fetch";
import {
  ControlAuthError,
  ControlPlaneAuthManager,
  normalizeControlPlaneBaseUrl,
  RequestInitFactory,
} from "../control-auth";
import {
  errorRequestPath,
  HyperbrowserError,
  networkErrorMessage,
  ResponseDecodingError,
} from "../error";
import {
  getRetryDelayMs,
  isRetryableNetworkError,
  RETRYABLE_STATUS_CODES,
  retryDelay,
  shouldRetryGet,
} from "../retry";

const normalizeHeaderKey = (key: string): string => key.toLowerCase();

const getRequestId = (response: Response): string | undefined => {
  return response.headers.get("x-request-id") || response.headers.get("request-id") || undefined;
};

/** The API's machine codes, such as SECRET_NOT_FOUND. */
const SERVER_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/;

/** Codes whose retryable status default (such as 503) would be wrong. */
const NON_RETRYABLE_ERROR_CODES = new Set([
  "SECRETS_ADMIN_REQUIRED",
  "SECRETS_NOT_CONFIGURED",
  "SECRET_KEY_UNAVAILABLE",
  "SECRET_DECRYPT_FAILED",
  "SECRET_ENVELOPE_INVALID",
  "SECRET_VALUE_INVALID",
]);

/** The sandbox and secret an error is about, when the API names them. */
const errorMessageContext = (errorData: {
  sandboxId?: unknown;
  details?: { env?: unknown; secretId?: unknown; version?: unknown } | null;
}): string => {
  let context = "";
  // A failed create may leave a sandbox the caller has to stop.
  if (typeof errorData.sandboxId === "string" && errorData.sandboxId.trim()) {
    context += ` (sandbox ${errorData.sandboxId.trim()})`;
  }
  // Which of several secrets could not be used.
  const secret = errorData.details;
  if (secret && typeof secret.env === "string" && secret.env.trim()) {
    const parts = [
      typeof secret.secretId === "string" ? `secret ${secret.secretId}` : undefined,
      typeof secret.version === "number" ? `version ${secret.version}` : undefined,
    ].filter(Boolean);
    context += ` (${secret.env.trim()}${parts.length > 0 ? `: ${parts.join(", ")}` : ""})`;
  }
  return context;
};

const toHeaderMap = (headers?: HeadersInit): Record<string, string> => {
  if (!headers) {
    return {};
  }
  if (Array.isArray(headers)) {
    return Object.fromEntries(
      headers.map(([key, value]) => [normalizeHeaderKey(key), String(value)])
    );
  }
  if (typeof (headers as { forEach?: unknown }).forEach === "function") {
    const values: Record<string, string> = {};
    (headers as { forEach: (callback: (value: string, key: string) => void) => void }).forEach(
      (value, key) => {
        values[normalizeHeaderKey(key)] = value;
      }
    );
    return values;
  }
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [
      normalizeHeaderKey(key),
      value === undefined ? "" : String(value),
    ])
  );
};

const normalizeRequestInit = (init?: RequestInit): RequestInit => {
  const requestHeaders = toHeaderMap(init?.headers);
  return {
    ...init,
    headers: {
      ...requestHeaders,
      "content-type": requestHeaders["content-type"] || "application/json",
    },
  };
};

export class BaseService {
  protected readonly auth: ControlPlaneAuthManager;
  protected readonly baseUrl: string;
  protected readonly timeout: number;

  constructor(auth: string | ControlPlaneAuthManager, baseUrl: string, timeout: number = 30000) {
    this.auth =
      typeof auth === "string"
        ? new ControlPlaneAuthManager({
            kind: "api_key",
            apiKey: auth,
          })
        : auth;
    this.baseUrl = normalizeControlPlaneBaseUrl(baseUrl);
    this.timeout = timeout;
  }

  /** Transient GET failures (429/502/503/504, network errors) retry up to three attempts. */
  protected async request<T>(
    path: string,
    init?: RequestInit | RequestInitFactory,
    params?: Record<string, string | number | string[] | undefined>,
    fullUrl: boolean = false
  ): Promise<T> {
    let failedAttempt = 1;
    for (;;) {
      const attemptState: { init?: RequestInit } = {};
      try {
        return await this.requestOnce<T>(path, init, params, fullUrl, attemptState);
      } catch (error) {
        const resolvedInit = attemptState.init ?? (typeof init === "function" ? undefined : init);
        const method = (resolvedInit?.method ?? "GET").toUpperCase();
        const signal = resolvedInit?.signal;
        if (
          signal?.aborted ||
          !(error instanceof HyperbrowserError) ||
          !shouldRetryGet(method, error, failedAttempt)
        ) {
          throw error;
        }
        await retryDelay(getRetryDelayMs(failedAttempt), signal ?? undefined);
        failedAttempt += 1;
      }
    }
  }

  private async requestOnce<T>(
    path: string,
    init?: RequestInit | RequestInitFactory,
    params?: Record<string, string | number | string[] | undefined>,
    fullUrl: boolean = false,
    attemptState: { init?: RequestInit } = {}
  ): Promise<T> {
    let response: Response | undefined;
    try {
      const url = new URL(fullUrl ? path : `${this.baseUrl}/api${path}`);

      if (params) {
        Object.entries(params).forEach(([key, value]) => {
          if (value !== undefined) {
            if (Array.isArray(value)) {
              value.forEach((item) => {
                url.searchParams.append(key, item.toString());
              });
            } else {
              url.searchParams.append(key, value.toString());
            }
          }
        });
      }

      const requestInit: RequestInit | RequestInitFactory =
        typeof init === "function"
          ? async () => {
              const normalized = normalizeRequestInit(await init());
              attemptState.init = normalized;
              return normalized;
            }
          : (() => {
              const normalized = normalizeRequestInit(init);
              attemptState.init = normalized;
              return normalized;
            })();
      response = await this.auth.fetch(url.toString(), requestInit, this.timeout);

      if (!response.ok) {
        let errorMessage: string;
        let errorDetails: unknown;
        let errorCode: string | undefined;
        let decodingFailed = false;
        let decodingCause: unknown;
        let retryable = RETRYABLE_STATUS_CODES.has(response.status);
        try {
          const errorData = await response.json();
          errorDetails = errorData;
          errorCode = typeof errorData?.code === "string" ? errorData.code : undefined;
          // Some routes send the code as "error" next to a message, for
          // example API_KEY_SCOPE_DENIED.
          if (
            errorCode === undefined &&
            errorData?.message &&
            typeof errorData.error === "string" &&
            SERVER_ERROR_CODE_PATTERN.test(errorData.error)
          ) {
            errorCode = errorData.error;
          }
          // The server knows better when it says so: an ambiguous process
          // start with secrets is a 502 that must not be retried blindly.
          if (typeof errorData?.retryable === "boolean") {
            retryable = errorData.retryable;
          } else if (errorCode !== undefined && NON_RETRYABLE_ERROR_CODES.has(errorCode)) {
            retryable = false;
          }
          const message = errorData.message || errorData.error;
          errorMessage =
            typeof message === "string" && message
              ? `${message}${errorMessageContext(errorData)}`
              : message || `HTTP error! status: ${response.status}`;
        } catch (error) {
          if (attemptState.init?.signal?.aborted) throw error;
          decodingFailed = true;
          decodingCause = error;
          errorMessage = `HTTP error! status: ${response.status}`;
        }
        const ErrorType = decodingFailed ? ResponseDecodingError : HyperbrowserError;
        throw new ErrorType(errorMessage, {
          statusCode: response.status,
          code: errorCode,
          requestId: getRequestId(response),
          retryable,
          service: "control",
          details: errorDetails,
          cause: decodingCause,
          method: attemptState.init?.method ?? "GET",
          path: errorRequestPath(path),
        });
      }

      const text = await response.text();
      if (!text) return {} as T;
      try {
        return JSON.parse(text) as T;
      } catch (cause) {
        throw new HyperbrowserError("Failed to parse JSON response", {
          statusCode: response.status,
          requestId: getRequestId(response),
          retryable: false,
          service: "control",
          cause,
          method: attemptState.init?.method ?? "GET",
          path: errorRequestPath(path),
        });
      }
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      if (error instanceof ControlAuthError) {
        throw new HyperbrowserError(error.message, {
          statusCode: error.statusCode,
          code: error.code,
          retryable: error.retryable,
          service: "control",
          details: error.details,
          cause: error.cause ?? error,
          method: attemptState.init?.method ?? "GET",
          path: errorRequestPath(path),
        });
      }

      throw new HyperbrowserError(
        networkErrorMessage(error, "Unknown error occurred"),
        {
          code: attemptState.init?.signal?.aborted ? "request_aborted" : undefined,
          retryable: !attemptState.init?.signal?.aborted && isRetryableNetworkError(error),
          method: attemptState.init?.method ?? "GET",
          path: errorRequestPath(path),
          service: "control",
          cause: error,
          statusCode: response?.status,
          requestId: response ? getRequestId(response) : undefined,
        }
      );
    }
  }
}
