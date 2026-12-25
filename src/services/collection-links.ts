import { HyperbrowserError, invalidRequest } from "../error";
import {
  CollectionLink,
  CollectionLinkListParams,
  CollectionLinkListResponse,
  CreateCollectionLinkParams,
  CreatedCollectionLink,
  WaitForCollectionLinkOptions,
} from "../types/collection-link";
import { sleep } from "../utils";
import { BaseService } from "./base";

/** Failed checks in a row that end a wait, each already retried by `request`. */
const MAX_POLL_FAILURES = 5;
const linkPath = (id: string): string => `/collection-links/${encodeURIComponent(id)}`;

/**
 * One-time links to a hosted page where your user types a login into one of
 * your vaults. The values are encrypted in their browser and can only be
 * filled into browser sessions, on the origins each field allows; no method
 * returns them.
 *
 * Methods that take `vault` accept its ID or its exact name.
 */
export class CollectionLinksService extends BaseService {
  constructor(
    apiKey: string,
    baseUrl: string,
    timeout: number | undefined,
    private readonly resolveVaultId: (vault: string) => Promise<string>
  ) {
    super(apiKey, baseUrl, timeout);
  }

  /** Create a link. Send its `url` only to the person whose login it is. */
  async create(vault: string, params: CreateCollectionLinkParams): Promise<CreatedCollectionLink> {
    const vaultId = await this.resolveVaultId(vault);
    return await this.request<CreatedCollectionLink>(
      `/vaults/${encodeURIComponent(vaultId)}/collection-links`,
      { method: "POST", body: JSON.stringify(params) }
    );
  }

  /** A vault's links, newest first. */
  async list(
    vault: string,
    params: CollectionLinkListParams = {}
  ): Promise<CollectionLinkListResponse> {
    const vaultId = await this.resolveVaultId(vault);
    return await this.request<CollectionLinkListResponse>(
      `/vaults/${encodeURIComponent(vaultId)}/collection-links`,
      undefined,
      { page: params.page, limit: params.limit }
    );
  }

  get(linkId: string): Promise<CollectionLink> {
    return this.request<CollectionLink>(linkPath(requireLinkId(linkId)));
  }

  /** Stop a pending link from being used. */
  revoke(linkId: string): Promise<CollectionLink> {
    return this.request<CollectionLink>(linkPath(requireLinkId(linkId)), { method: "DELETE" });
  }

  /**
   * Poll a link until it's no longer pending. Check the result's `status`: it
   * is `"completed"` only when the login was stored, and otherwise
   * `"expired"` or `"revoked"`. Fails with the code `wait_timeout` after
   * `timeoutMs`.
   */
  async waitForCompletion(
    linkId: string,
    options: WaitForCollectionLinkOptions = {}
  ): Promise<CollectionLink> {
    const { timeoutMs, pollIntervalMs = 2_000 } = options;
    if (timeoutMs !== undefined && !(timeoutMs >= 0)) {
      throw invalidRequest("timeoutMs must not be negative");
    }
    if (!(pollIntervalMs > 0)) {
      throw invalidRequest("pollIntervalMs must be positive");
    }
    const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
    let failures = 0;
    for (;;) {
      try {
        const link = await this.get(linkId);
        failures = 0;
        if (link.status !== "pending") {
          return link;
        }
      } catch (error) {
        // A wait can last hours, so a brief outage doesn't end it.
        failures += 1;
        if (
          !(error instanceof HyperbrowserError) ||
          !error.retryable ||
          failures >= MAX_POLL_FAILURES
        ) {
          throw error;
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new HyperbrowserError(`Collection link ${linkId} is still pending`, {
          code: "wait_timeout",
          retryable: true,
          service: "control",
        });
      }
      await sleep(Math.min(pollIntervalMs, remaining));
    }
  }
}

const requireLinkId = (linkId: string): string => {
  if (typeof linkId !== "string" || !linkId.trim()) {
    throw invalidRequest("A collection link ID is required");
  }
  return linkId.trim();
};
