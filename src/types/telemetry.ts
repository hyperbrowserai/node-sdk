export type SessionTelemetryCategory =
  | "console"
  | "network"
  | "page"
  | "captcha"
  | "download"
  | "credential"
  | "agent"
  | "session";

export interface SessionTelemetryConsoleData {
  /** Written by the page. */
  text: string;
  level: "log" | "debug" | "info" | "warning" | "error";
}

export interface SessionTelemetryCaptchaData {
  captcha?: string;
  status?: string;
  error?: string;
  pageUrl?: string;
  [key: string]: unknown;
}

/** IDs, never a value. `reason` is set when a fill was refused. */
export interface SessionTelemetryCredentialData {
  secretId?: string;
  vaultId?: string;
  origin?: string;
  reason?: string;
}

/** What each event type carries in `data`. */
export interface SessionTelemetryEventData {
  console_log: SessionTelemetryConsoleData;
  console_error: SessionTelemetryConsoleData;
  network_response: {
    url: string;
    method: string;
    statusCode: number;
    requestBodySize: number;
    responseBodySize: number;
    requestContentType: string;
    responseContentType: string;
  };
  page_navigation: { url: string };
  page_tab_opened: { url: string };
  captcha_detected: SessionTelemetryCaptchaData;
  captcha_solved: SessionTelemetryCaptchaData;
  captcha_error: SessionTelemetryCaptchaData;
  file_downloaded: { path: string };
  credential_filled: SessionTelemetryCredentialData;
  credential_fill_refused: SessionTelemetryCredentialData;
  agent_step: {
    jobId: string;
    agent: string;
    step: number;
    /** On model calls. */
    provider?: string;
    model?: string;
    inputTokens?: number;
    outputTokens?: number;
    creditsUsed?: number;
    durationMs?: number;
  };
  agent_task_finished: {
    jobId: string;
    agent: string;
    outcome: string;
    steps: number;
    creditsUsed: number;
    durationMs?: number;
  };
  session_closed: { closeReason: string };
}

export type SessionTelemetryEventType = keyof SessionTelemetryEventData;

/**
 * Something that happened in a session. Checking `type` narrows `data`. New
 * types can appear, so give a `switch` a default. An event over 16 KB is cut
 * to fit, which sets `truncated`.
 */
export type SessionTelemetryEvent = {
  [Type in SessionTelemetryEventType]: {
    type: Type;
    category: SessionTelemetryCategory;
    /** Unix milliseconds. */
    timestamp: number;
    sessionId: string;
    /** The tab's CDP target ID, on tab, CAPTCHA and credential events. */
    pageId: string | null;
    truncated: boolean;
    data: SessionTelemetryEventData[Type];
  };
}[SessionTelemetryEventType];

export interface SessionTelemetryEnvelope {
  /** The event's place in the session; pass it as `lastEventId` to resume after it. */
  seq: number;
  event: SessionTelemetryEvent;
}

export interface SessionTelemetryFilter {
  types?: SessionTelemetryEventType[];
  categories?: SessionTelemetryCategory[];
}

export interface SessionTelemetryStreamParams extends SessionTelemetryFilter {
  /** Resume after the event with this `seq`. */
  lastEventId?: number;
  /** Start at the oldest event still kept, instead of at new ones. */
  replay?: "all";
  /** Ends the stream; the iteration then throws with code `request_aborted`. */
  signal?: AbortSignal;
  /**
   * Resume by itself after a dropped connection. Defaults to true; gives up
   * after 10 failed attempts in a row.
   */
  reconnect?: boolean;
}

export interface SessionTelemetryListParams extends SessionTelemetryFilter {
  /** Only events after this `seq`. Defaults to 0. */
  afterSeq?: number;
  /** 1 to 500. Defaults to 100. */
  limit?: number;
  /** Defaults to "asc", oldest first. "desc" returns the newest events. */
  order?: "asc" | "desc";
}

export interface SessionTelemetryListResponse {
  events: SessionTelemetryEnvelope[];
  /** Pass it as `afterSeq` to read what came after this page. */
  nextSeq: number;
  hasMore: boolean;
  /** The oldest event still kept, or null when there is none. */
  oldestSeq: number | null;
  /** The session had events, and they are no longer kept. */
  bufferExpired: boolean;
}

export type OtlpSignal = "logs" | "traces";

/** Where the team's session telemetry is exported. */
export interface OtlpDestination {
  id: string;
  endpoint: string;
  signals: OtlpSignal[];
  /** Header values are never returned. */
  headerNames: string[];
  lastExportAt: string | null;
  consecutiveFailures: number;
  lastError: string | null;
  lastErrorAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OtlpDestinationResponse {
  destination: OtlpDestination | null;
}

export interface SetOtlpDestinationParams {
  /** Base URL of an OTLP/HTTP receiver, without `/v1/logs` or `/v1/traces`. */
  endpoint: string;
  /** Defaults to both. */
  signals?: OtlpSignal[];
  /**
   * Sent with every export. Replaces all stored headers; leave it out to keep
   * them, which is only allowed while the endpoint stays on the same host.
   */
  headers?: Record<string, string>;
}

export interface OtlpDestinationTestResult {
  success: boolean;
  /** Set when the test could not be run at all. */
  error?: string;
  results: {
    signal: OtlpSignal;
    success: boolean;
    statusCode?: number;
    error?: string;
  }[];
}
