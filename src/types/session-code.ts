export interface PlaywrightExecuteParams {
  /**
   * JavaScript or TypeScript run as the body of an async function. `page`,
   * `context` and `browser` are Playwright objects for the session's browser.
   * What it returns becomes `result`.
   */
  code: string;
  /**
   * Name of the executor to run in: 1–64 letters, digits, underscores or
   * dashes. Executors run at the same time, each with a tab of its own. Calls
   * to one executor run one after another. Default: "default", which uses the
   * session's visible tab.
   */
  executor?: string;
  /** Seconds the code may run: 1–120, default 60. */
  timeoutSeconds?: number;
}

/** What the code threw, or why it was stopped. */
export interface SessionCodeError {
  name: string;
  message: string;
  stack?: string;
}

export interface PlaywrightExecuteTab {
  targetId: string;
  /** Whether this call opened the tab. */
  created: boolean;
}

export interface PlaywrightExecuteResponse<T = unknown> {
  /** False when the code threw or ran out of time. That does not reject. */
  success: boolean;
  result?: T;
  stdout: string;
  stderr: string;
  error: SessionCodeError | null;
  tab?: PlaywrightExecuteTab;
  executor: string;
  durationMs: number;
  /** Whether output or the result was cut to the size limit. */
  truncated: boolean;
}

export interface PlaywrightExecutor {
  name: string;
  state: string;
  targetId?: string;
  createdAt?: string;
  lastUsedAt?: string;
}

export interface PlaywrightExecutorsResponse {
  executors: PlaywrightExecutor[];
  playwrightVersion: string;
}

export interface ReplExecuteParams {
  /**
   * JavaScript to evaluate. Top-level variables stay for later calls. Only
   * what it prints with `repl.write()`, `console` or `repl.emitImage()` is
   * returned.
   */
  code: string;
  /** Start a fresh REPL first. */
  reset?: boolean;
  /** Seconds the code may run: 1–120, default 60. */
  timeoutSeconds?: number;
}

export type ReplContent =
  | { type: "text"; channel: "write" | "stdout" | "stderr"; text: string }
  | { type: "image"; mimeType: string; /** Base64. */ data: string };

export interface ReplExecuteResponse {
  /** False when the code threw or ran out of time. That does not reject. */
  success: boolean;
  /** Changes when the REPL was replaced, which loses its variables. */
  replId: string;
  content: ReplContent[];
  contentTruncated: boolean;
  durationMs: number;
  error: SessionCodeError | null;
  /** Whether this call ended the REPL. The next one starts a fresh one. */
  replTerminated: boolean;
}
