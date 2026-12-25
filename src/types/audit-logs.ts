export type AuditLogAuthMethod =
  | "api_key"
  | "dashboard_session"
  | "cli_oauth"
  | "mcp_oauth"
  | "session_token"
  | "none";

export type AuditLogOutcome = "success" | "denied" | "error";

export interface AuditLogListParams {
  /**
   * A string must be ISO 8601 with an offset, such as `2026-12-01T00:00:00Z`.
   * Defaults to 24 hours before `end`. A period can be at most 31 days.
   */
  start?: Date | string;
  /** Defaults to now. */
  end?: Date | string;
  /** Include requests that only read data. They are left out by default. */
  includeReads?: boolean;
  authMethod?: AuditLogAuthMethod;
  apiKeyId?: string;
  /** An action such as `api-keys.create`, or a group such as `api-keys.*`. */
  action?: string;
  outcome?: AuditLogOutcome;
  /** Text in a path, email, API key identifier, IP address, request ID or resource ID. */
  search?: string;
  /** At most 100. Defaults to 50. */
  limit?: number;
  /** The previous page's `nextCursor`, with the same filters. */
  cursor?: string;
}

export interface AuditLogEvent {
  eventId: string;
  /** When the request finished. */
  timestamp: string;
  teamId: string;
  authMethod: AuditLogAuthMethod;
  actor: {
    userId: string | null;
    email: string | null;
    apiKeyId: string | null;
    /** The start of the API key, to recognize it by. */
    apiKeyIdentifier: string | null;
    oauthClientId: string | null;
  };
  action: string;
  resourceId: string | null;
  method: string;
  path: string;
  status: number;
  outcome: AuditLogOutcome;
  denialReason: string | null;
  clientIp: string | null;
  userAgent: string | null;
  requestId: string | null;
  /** What changed. Its fields depend on the action, and never hold secrets. */
  detail: Record<string, unknown> | null;
}

export interface AuditLogListResponse {
  /** Newest first. */
  events: AuditLogEvent[];
  /** Null on the last page. */
  nextCursor: string | null;
}
