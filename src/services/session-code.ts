import {
  PlaywrightExecuteParams,
  PlaywrightExecuteResponse,
  PlaywrightExecutorsResponse,
  ReplExecuteParams,
  ReplExecuteResponse,
} from "../types/session-code";
import { BaseService } from "./base";

const DEFAULT_TIMEOUT_SECONDS = 60;
const MAX_TIMEOUT_SECONDS = 120;
const CONTROL_TIMEOUT_MS = 40_000;

const requireCode = (code: unknown): void => {
  if (typeof code !== "string" || !code) {
    throw new TypeError("code must be a non-empty string");
  }
};

const requireExecutor = (executor: unknown): void => {
  if (typeof executor !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(executor)) {
    throw new TypeError("executor must be 1 to 64 letters, digits, underscores or dashes");
  }
};

class SessionCodeService extends BaseService {
  /**
   * Sends code once: a POST is never retried, since the code may already have
   * run. The HTTP timeout outlasts the code's own, so the API decides when an
   * outcome is unknown.
   */
  protected async run<T>(sessionId: string, path: string, body: object): Promise<T> {
    const { timeoutSeconds = DEFAULT_TIMEOUT_SECONDS } = body as { timeoutSeconds?: number };
    if (
      !Number.isInteger(timeoutSeconds) ||
      timeoutSeconds < 1 ||
      timeoutSeconds > MAX_TIMEOUT_SECONDS
    ) {
      throw new RangeError(
        `timeoutSeconds must be an integer between 1 and ${MAX_TIMEOUT_SECONDS}`
      );
    }
    return this.request<T>(`/session/${encodeURIComponent(sessionId)}${path}`, {
      method: "POST",
      body: JSON.stringify(body),
      timeout: Math.max(this.timeout, (timeoutSeconds + 35) * 1000),
    });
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
    requireCode(params.code);
    if (params.executor !== undefined) requireExecutor(params.executor);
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
    requireExecutor(name);
    await this.request(`/session/${encodeURIComponent(sessionId)}/playwright/executors/${name}`, {
      method: "DELETE",
      timeout: Math.max(this.timeout, CONTROL_TIMEOUT_MS),
    });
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
    requireCode(params.code);
    return this.run(sessionId, "/repl", params);
  }

  /** Start a fresh REPL, losing the current one's variables. */
  async reset(sessionId: string): Promise<ReplExecuteResponse> {
    return this.run(sessionId, "/repl", { reset: true });
  }
}
