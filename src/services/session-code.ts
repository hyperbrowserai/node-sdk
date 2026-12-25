import { PlaywrightExecuteParams, PlaywrightExecuteResponse } from "../types/session-code";
import { HyperbrowserError } from "../error";
import { BaseService } from "./base";

const DEFAULT_TIMEOUT_SECONDS = 60;

/** Failures to connect: the code never left this machine. */
const NOT_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

const outcomeUnknown = (reason: string, error?: HyperbrowserError): HyperbrowserError =>
  new HyperbrowserError(
    `The code was sent but its outcome is unknown, so it may have run (${reason}). ` +
      "Check the page before running it again.",
    {
      code: "outcome_unknown",
      retryable: false,
      service: "control",
      statusCode: error?.statusCode,
      requestId: error?.requestId,
      details: error?.details,
      method: error?.method,
      path: error?.path,
      cause: error,
    }
  );

/**
 * Whether a failed request may still have run its code. The API's own errors
 * carry a code and say for themselves. Without one, a lost connection or a
 * gateway's 5xx says nothing about it.
 */
const mayHaveRun = ({ code, statusCode, cause }: HyperbrowserError): boolean =>
  code === undefined &&
  !NOT_SENT_CODES.has((cause as { code?: string } | undefined)?.code ?? "") &&
  (statusCode === undefined || statusCode < 400 || statusCode >= 500);

/** Runs Playwright code next to a session's browser. Not generally available yet. */
export class SessionPlaywrightService extends BaseService {
  /**
   * Run Playwright code. Variables do not carry over to the next call. Code
   * that throws resolves with `success: false`. The request is never retried:
   * an `outcome_unknown` error means the code may have run, so check the page
   * before running it again.
   */
  async execute<T = unknown>(
    sessionId: string,
    params: PlaywrightExecuteParams
  ): Promise<PlaywrightExecuteResponse<T>> {
    const { timeoutSeconds = DEFAULT_TIMEOUT_SECONDS } = params;
    let response: PlaywrightExecuteResponse<T>;
    try {
      response = await this.request<PlaywrightExecuteResponse<T>>(
        `/session/${encodeURIComponent(sessionId)}/playwright/execute`,
        {
          method: "POST",
          body: JSON.stringify(params),
          // Outlasts the code's own, so the API decides when an outcome is unknown.
          timeout: Math.max(this.timeout, (timeoutSeconds + 35) * 1000),
        }
      );
    } catch (error) {
      if (error instanceof HyperbrowserError && mayHaveRun(error)) {
        throw outcomeUnknown(error.message.replace(/^\[Hyperbrowser\]: /, ""), error);
      }
      throw error;
    }
    if (typeof response?.success !== "boolean") {
      throw outcomeUnknown("unreadable response");
    }
    return response;
  }
}
