import fetch, { HeadersInit, RequestInit, Response } from "node-fetch";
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

export class BaseService {
  constructor(
    protected readonly apiKey: string,
    protected readonly baseUrl: string,
    protected readonly timeout: number = 30000
  ) {}

  /** Transient GET failures (429/502/503/504, network errors) retry up to three attempts. */
  protected async request<T>(
    path: string,
    init?: RequestInit,
    params?: Record<string, string | number | string[] | undefined>,
    fullUrl: boolean = false
  ): Promise<T> {
    const method = (init?.method ?? "GET").toUpperCase();
    let failedAttempt = 1;
    for (;;) {
      try {
        return await this.requestOnce<T>(path, init, params, fullUrl);
      } catch (error) {
        if (
          init?.signal?.aborted ||
          !(error instanceof HyperbrowserError) ||
          !shouldRetryGet(method, error, failedAttempt)
        ) {
          throw error;
        }
        await retryDelay(getRetryDelayMs(failedAttempt), init?.signal ?? undefined);
        failedAttempt += 1;
      }
    }
  }

  private async requestOnce<T>(
    path: string,
    init?: RequestInit,
    params?: Record<string, string | number | string[] | undefined>,
    fullUrl: boolean = false
  ): Promise<T> {
    const response = await this.send(path, init, params, fullUrl);
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw this.transportError(error, path, init, response);
    }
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
        method: init?.method ?? "GET",
        path: errorRequestPath(path),
      });
    }
  }

  /** Wraps a failure below HTTP: the connection, a timeout or an abort. */
  protected transportError(
    error: unknown,
    path: string,
    init?: RequestInit,
    response?: Response
  ): HyperbrowserError {
    return new HyperbrowserError(networkErrorMessage(error, "Unknown error occurred"), {
      code: init?.signal?.aborted ? "request_aborted" : undefined,
      retryable: !init?.signal?.aborted && isRetryableNetworkError(error),
      method: init?.method ?? "GET",
      path: errorRequestPath(path),
      service: "control",
      cause: error,
      statusCode: response?.status,
      requestId: response ? getRequestId(response) : undefined,
    });
  }

  /** Sends one request and returns its response, body unread; throws unless it is a 2xx. */
  protected async send(
    path: string,
    init?: RequestInit,
    params?: Record<string, string | number | string[] | undefined>,
    fullUrl: boolean = false
  ): Promise<Response> {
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

      const headerKeys = Object.keys(init?.headers || {});
      const contentTypeKey = headerKeys.find(
        (key) => key.toLowerCase() === "content-type"
      ) as keyof HeadersInit;

      const requestTimeout = init?.timeout ?? this.timeout;

      response = await fetch(url.toString(), {
        ...init,
        timeout: requestTimeout,
        headers: {
          "x-api-key": this.apiKey,
          ...(contentTypeKey && init?.headers
            ? { "content-type": init.headers[contentTypeKey] as string }
            : { "content-type": "application/json" }),
          ...init?.headers,
        },
      });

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
          if (init?.signal?.aborted) throw error;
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
          method: init?.method ?? "GET",
          path: errorRequestPath(path),
        });
      }

      return response;
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw this.transportError(error, path, init, response);
    }
  }
}
