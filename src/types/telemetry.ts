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

/** The credential used, the inputs filled and, for a refusal, its `reason`; never a value. */
export type SessionTelemetryCredentialData = Record<string, unknown>;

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
  downloads_archive_completed: Record<string, unknown>;
  downloads_archive_failed: Record<string, unknown>;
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
 * to fit, which sets `truncated`: long strings are shortened, and nested
 * credential details can be left out.
 */
export type SessionTelemetryEvent = {
  [Type in SessionTelemetryEventType]: {
    type: Type;
    category: SessionTelemetryCategory;
    /** Unix milliseconds. */
    timestamp: number;
    sessionId: string;
    pageId: string | null;
    targetId: string | null;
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
  /** Only events before this `seq`; pages backwards with `order: "desc"`. */
  beforeSeq?: number;
  /** 1 to 500. Defaults to 100. */
  limit?: number;
  /** Defaults to "asc", oldest first. */
  order?: "asc" | "desc";
}

export interface SessionTelemetryListResponse {
  events: SessionTelemetryEnvelope[];
  /** The next page's `afterSeq`, or its `beforeSeq` with `order: "desc"`. */
  nextSeq: number;
  hasMore: boolean;
  /** The oldest event still kept, or null when there is none. */
  oldestSeq: number | null;
  /** The session had events, and they are no longer kept. */
  bufferExpired: boolean;
}

export interface SessionPageVisit {
  id: string;
  sessionId: string;
  teamId: string;
  url: string;
  /** Unix milliseconds. */
  timestamp: number;
  createdAt: string;
  updatedAt: string;
}

export type SessionConsoleLogLevel = "log" | "debug" | "info" | "error" | "warning";

interface SessionLogQueryParams {
  search?: string;
  /** Unix milliseconds. */
  afterTimestamp?: number;
  /** Unix milliseconds. */
  beforeTimestamp?: number;
  /** By timestamp. Defaults to "desc", newest first. */
  order?: "asc" | "desc";
  /** 1 to 10,000. Defaults to 1,000. */
  limit?: number;
}

export interface SessionConsoleLogListParams extends SessionLogQueryParams {
  logLevels?: SessionConsoleLogLevel[];
}

export interface SessionConsoleLog {
  id: string;
  sessionId: string;
  teamId: string;
  pageId: string;
  log: string;
  logLevel: string;
  /** Unix milliseconds. */
  timestamp: number;
  createdAt: string;
  updatedAt: string;
}

export interface SessionConsoleLogListResponse {
  consoleLogs: SessionConsoleLog[];
  /** Every page the session visited; `pageId` refers to these. */
  pages: SessionPageVisit[];
}

export interface SessionNetworkCallListParams extends SessionLogQueryParams {
  methods?: ("GET" | "POST" | "PUT" | "DELETE" | "PATCH" | "OPTIONS" | "HEAD")[];
  /** Exact codes such as "404", or "2xx" to "5xx". */
  statusCodes?: string[];
}

export interface SessionNetworkCall {
  id: string;
  sessionId: string;
  teamId: string;
  pageId: string;
  url: string;
  method: string;
  statusCode: number;
  timing: unknown;
  /** Unix milliseconds. */
  timestamp: number;
  requestBodySize: number | null;
  responseBodySize: number | null;
  requestContentType: string | null;
  responseContentType: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SessionNetworkCallListResponse {
  networkCalls: SessionNetworkCall[];
  /** Every page the session visited; `pageId` refers to these. */
  pages: SessionPageVisit[];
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
