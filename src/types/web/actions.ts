export type FetchActionsMode = "strict" | "bestEffort";

export type FetchActionClickButton = "left" | "middle" | "right";
export type FetchActionWaitSelectorState = "attached" | "visible" | "hidden";
export type FetchActionWaitLoadState = "domcontentloaded" | "load" | "networkidle";
export type FetchActionScrollTarget = "start" | "end";

export interface FetchActionClick {
  type: "click";
  selector: string;
  button?: FetchActionClickButton;
  doubleClick?: boolean;
  timeoutMs?: number;
}

export interface FetchActionType {
  type: "type";
  selector: string;
  text: string;
  delayMs?: number;
  clear?: boolean;
  timeoutMs?: number;
}

export interface FetchActionScrollBy {
  type: "scroll";
  deltaY: number;
  deltaX?: number;
  timeoutMs?: number;
}

export interface FetchActionScrollTo {
  type: "scroll";
  to: FetchActionScrollTarget;
  timeoutMs?: number;
}

export type FetchActionScroll = FetchActionScrollBy | FetchActionScrollTo;

export interface FetchActionWaitDuration {
  type: "wait";
  until: "duration";
  durationMs: number;
}

export interface FetchActionWaitSelector {
  type: "wait";
  until: "selector";
  selector: string;
  state?: FetchActionWaitSelectorState;
  timeoutMs?: number;
}

export interface FetchActionWaitState {
  type: "wait";
  until: "state";
  state: FetchActionWaitLoadState;
  timeoutMs?: number;
  idleTimeMs?: number;
}

export type FetchActionWait =
  | FetchActionWaitDuration
  | FetchActionWaitSelector
  | FetchActionWaitState;

export interface FetchActionJs {
  type: "js";
  code: string;
  timeoutMs?: number;
}

export type FetchActionStep =
  | FetchActionClick
  | FetchActionType
  | FetchActionScroll
  | FetchActionWait
  | FetchActionJs;

export interface FetchActionsOptions {
  steps?: FetchActionStep[];
  /** Total time budget for all steps, in milliseconds. */
  timeoutMs?: number;
  /**
   * `strict` fails the fetch on the first failing step. `bestEffort` records the
   * failure in `actionReplay` and continues, except that exceeding the total
   * `timeoutMs` still fails the fetch. Defaults to `strict`.
   */
  mode?: FetchActionsMode;
}

export interface FetchActionReplayFailure {
  stepIndex: number;
  /** The step that failed. `text` and `code` values are returned as "[REDACTED]". */
  step: Record<string, unknown>;
  pageUrlAtFailure?: string;
  timeoutMsApplied: number;
  timedOut: boolean;
  error: {
    name?: string;
    message: string;
  };
}

export interface FetchActionReplayResult {
  stepIndex: number;
  /** Value returned by the step. Only `js` steps produce results. */
  value: unknown;
}

export interface FetchActionReplay {
  strictMode: boolean;
  failures: FetchActionReplayFailure[];
  results: FetchActionReplayResult[];
}
