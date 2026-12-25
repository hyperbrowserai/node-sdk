import {
  PlaywrightExecuteParams,
  PlaywrightExecuteResponse,
  PlaywrightExecutorsResponse,
  ReplExecuteParams,
  ReplExecuteResponse,
} from "../types/session-code";
import { HyperbrowserError } from "../error";
import { BaseService } from "./base";

const DEFAULT_TIMEOUT_SECONDS = 60;
const CONTROL_TIMEOUT_MS = 40_000;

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

class SessionCodeService extends BaseService {
  /**
   * Sends code once: a POST is never retried, since the code may already have
   * run. The HTTP timeout outlasts the code's own, so the API decides when an
   * outcome is unknown.
   */
  protected async run<T extends { success: boolean }>(
    sessionId: string,
    path: string,
    body: object
  ): Promise<T> {
    const { timeoutSeconds = DEFAULT_TIMEOUT_SECONDS } = body as { timeoutSeconds?: number };
    let response: T;
    try {
      response = await this.request<T>(`/session/${encodeURIComponent(sessionId)}${path}`, {
        method: "POST",
        body: JSON.stringify(body),
        timeout: Math.max(this.timeout, (timeoutSeconds + 35) * 1000),
      });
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

/** Runs Playwright code next to a session's browser. Not generally available yet. */
export class SessionPlaywrightService extends SessionCodeService {
  /**
   * Run Playwright code. Variables do not carry over to the next call. Code
   * that throws resolves with `success: false`. An `outcome_unknown` error
   * means the code may have run: check the page before running it again.
   */
  async execute<T = unknown>(
    sessionId: string,
    params: PlaywrightExecuteParams
  ): Promise<PlaywrightExecuteResponse<T>> {
    return this.run(sessionId, "/playwright/execute", params);
  }

  /** List the session's executors. */
  async listExecutors(sessionId: string): Promise<PlaywrightExecutorsResponse> {
    return this.request(`/session/${encodeURIComponent(sessionId)}/playwright/executors`, {
      timeout: Math.max(this.timeout, CONTROL_TIMEOUT_MS),
    });
  }

  /** Stop an executor, along with code it is running, and close its tab. */
  async deleteExecutor(sessionId: string, name: string): Promise<void> {
    await this.request(
      `/session/${encodeURIComponent(sessionId)}/playwright/executors/${encodeURIComponent(name)}`,
      { method: "DELETE", timeout: Math.max(this.timeout, CONTROL_TIMEOUT_MS) }
    );
  }
}

/** A JavaScript REPL next to a session's browser. Not generally available yet. */
export class SessionReplService extends SessionCodeService {
  /**
   * Evaluate code in the session's REPL, which keeps its variables between
   * calls. Code that throws resolves with `success: false`. An
   * `outcome_unknown` error means the code may have run.
   */
  async execute(sessionId: string, params: ReplExecuteParams): Promise<ReplExecuteResponse> {
    return this.run(sessionId, "/repl", params);
  }

  /** Start a fresh REPL, losing the current one's variables. */
  async reset(sessionId: string): Promise<ReplExecuteResponse> {
    return this.run(sessionId, "/repl", { reset: true });
  }
}
