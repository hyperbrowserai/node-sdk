import fetch, { HeadersInit, RequestInit, Response } from "node-fetch";
import type { Readable } from "node:stream";
import { errorRequestPath, HyperbrowserError, HyperbrowserService } from "./error";

/**
 * The maximum number of redirects a single request follows before failing.
 */
export const MAX_REDIRECT_HOPS = 5;

/**
 * How long a redirect response may take to finish its body before the
 * redirect chain gives up waiting for it.
 */
const REDIRECT_DRAIN_TIMEOUT_MS = 5000;

/**
 * Headers that must never leave the origin the request was made for. A
 * redirect to a different origin strips every one of these, so a redirecting
 * endpoint cannot collect the API key, a runtime token or session cookies.
 */
const SENSITIVE_HEADERS = [
  "authorization",
  "x-api-key",
  "cookie",
  "cookie2",
  "x-session-id",
  "host",
];

/** Sent with a request body; meaningless once the body is dropped. */
const BODY_HEADERS = ["content-type", "content-length", "transfer-encoding"];

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * A URL or Location value with its query and fragment removed, for error
 * messages: presigned download URLs authorize themselves in the query
 * string, which must never reach logs.
 */
const withoutQuery = (value: string | URL): string => {
  const text = value instanceof URL ? value.toString() : value;
  return text.split("?")[0].split("#")[0];
};

type HeaderRecord = Record<string, string>;

const toHeaderRecord = (headers: HeadersInit | undefined): HeaderRecord => {
  if (headers && typeof (headers as Iterable<[string, string]>)[Symbol.iterator] === "function") {
    // Covers node-fetch Headers instances and [name, value] arrays.
    const record: HeaderRecord = {};
    for (const [name, value] of headers as Iterable<[string, string]>) {
      if (value !== undefined) {
        record[name] = value;
      }
    }
    return record;
  }
  if (headers && typeof headers === "object") {
    const record: HeaderRecord = {};
    for (const [name, value] of Object.entries(headers)) {
      if (value !== undefined) {
        record[name] = String(value);
      }
    }
    return record;
  }
  return {};
};

const withoutHeaders = (headers: HeaderRecord, removed: string[]): HeaderRecord => {
  const gone = new Set(removed.map((name) => name.toLowerCase()));
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !gone.has(name.toLowerCase()))
  );
};

/** Whether a body can be re-sent when a redirect preserves the method. */
const isReplayableBody = (body: RequestInit["body"]): boolean =>
  body === undefined ||
  body === null ||
  typeof body === "string" ||
  Buffer.isBuffer(body) ||
  body instanceof Uint8Array ||
  (typeof ArrayBuffer !== "undefined" && body instanceof ArrayBuffer) ||
  (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams);

export interface RedirectSafeFetchOptions {
  /** The path or URL the caller requested, for error messages. */
  path?: string;
  /** The service the request belongs to, for error messages. */
  service?: HyperbrowserService;
}

/**
 * Consumes a redirect response to its end so node-fetch and the HTTP agent
 * release its connection. The body is discarded as it arrives rather than
 * buffered: the target of a redirect is untrusted and may answer a hop with
 * a very large body. A body that never ends is abandoned after
 * REDIRECT_DRAIN_TIMEOUT_MS so it cannot hold the redirect chain hostage.
 */
const drainRedirectResponse = async (
  response: Response,
  signal?: RequestInit["signal"]
): Promise<void> => {
  const body = (response.body as Readable | null) ?? null;
  if (!body) {
    return;
  }
  try {
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        body.destroy();
        finish();
      }, REDIRECT_DRAIN_TIMEOUT_MS);
      // node-fetch destroys the response body with an error when the
      // request or socket fails; the listener keeps that from surfacing as
      // an unhandled "error" event.
      body.once("error", finish);
      body.once("close", finish);
      body.once("end", finish);
      body.resume();
    });
  } catch (error) {
    // A canceled request must not continue down the redirect chain. Any
    // other failure to release the redirect page does not matter: the
    // Location header is all we needed from it.
    if (signal?.aborted) {
      throw error;
    }
  }
};

/**
 * Fetch a URL without ever forwarding credentials to another origin.
 *
 * Redirects back to the same origin the request started from are followed
 * with standard method semantics (301/302/303 rewrite POST to GET; 307/308
 * re-send the method and body). A redirect to a different origin is followed
 * only as a bodyless GET or HEAD, with every sensitive header removed: this
 * keeps presigned download URLs (which authorize themselves in the query
 * string) working while an API key, runtime token or cookie can never be
 * collected by a redirect target. Anything else — a redirect that would
 * re-send a body or a non-GET method to another origin, a body that cannot
 * be replayed, or more than MAX_REDIRECT_HOPS redirects — fails with a clear
 * error instead of being followed.
 */
export async function fetchRedirectSafe(
  url: string,
  init: RequestInit,
  options: RedirectSafeFetchOptions = {}
): Promise<Response> {
  const credentialOrigin = new URL(url).origin;
  let currentUrl = url;
  let method = (init.method ?? "GET").toUpperCase();
  let body = init.body;
  // Credentials are attached to this origin only, and only until the chain
  // first leaves it; a later hop back never re-attaches them.
  let headers = toHeaderRecord(init.headers);

  const fail = (code: string, message: string): never => {
    throw new HyperbrowserError(message, {
      code,
      retryable: false,
      service: options.service ?? "control",
      method,
      path: errorRequestPath(options.path ?? url),
    });
  };

  let redirects = 0;
  for (;;) {
    const response = await fetch(currentUrl, {
      ...init,
      redirect: "manual",
      method,
      headers,
      body,
    });

    if (!REDIRECT_STATUSES.has(response.status)) {
      return response;
    }

    redirects += 1;
    const location = response.headers.get("location");
    if (redirects > MAX_REDIRECT_HOPS) {
      await drainRedirectResponse(response, init.signal);
      fail("too_many_redirects", `Too many redirects while requesting ${withoutQuery(url)}`);
    }

    if (!location) {
      return response;
    }

    await drainRedirectResponse(response, init.signal);

    const nextUrl: URL = (() => {
      try {
        return new URL(location, currentUrl);
      } catch {
        return fail("invalid_redirect", `Invalid redirect location from ${withoutQuery(currentUrl)}`);
      }
    })();

    const rewriteToGet =
      response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST");
    if (rewriteToGet) {
      method = "GET";
      body = undefined;
      headers = withoutHeaders(headers, BODY_HEADERS);
    } else if (!isReplayableBody(body)) {
      fail(
        "redirect_body_not_replayable",
        `Redirect from ${withoutQuery(currentUrl)} would have to re-send a request body that cannot be replayed`
      );
    }

    if (nextUrl.origin !== credentialOrigin) {
      if (method !== "GET" && method !== "HEAD") {
        fail(
          "redirect_not_allowed",
          `Refusing to follow a redirect from ${withoutQuery(currentUrl)} to ${withoutQuery(nextUrl)} because it would re-send ${method} to a different origin`
        );
      }
      if (body !== undefined && body !== null) {
        fail(
          "redirect_not_allowed",
          `Refusing to follow a redirect from ${withoutQuery(currentUrl)} to ${withoutQuery(nextUrl)} because it would send a request body to a different origin`
        );
      }
      headers = withoutHeaders(headers, SENSITIVE_HEADERS);
    }

    currentUrl = nextUrl.toString();
  }
}
