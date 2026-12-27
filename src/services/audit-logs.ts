import { AuditLogListParams, AuditLogListResponse } from "../types/audit-logs";
import { BaseService } from "./base";

/**
 * Who did what in your team. Needs an API key with the `audit-logs.read`
 * scope, and a plan that includes audit logs.
 */
export class AuditLogsService extends BaseService {
  /** One page of events, newest first. Searches the last 24 hours by default. */
  async list(params: AuditLogListParams = {}): Promise<AuditLogListResponse> {
    const { start, end, includeReads, ...filters } = params;
    return this.request<AuditLogListResponse>("/audit-logs", undefined, {
      ...filters,
      includeReads: includeReads?.toString(),
      start: start instanceof Date ? start.toISOString() : start,
      end: end instanceof Date ? end.toISOString() : end,
    });
  }
}
