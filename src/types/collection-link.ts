/** The input a collection link's page shows. A `"totp"` field takes an authenticator setup key. */
export type CollectionFieldType = "username" | "password" | "totp";

export interface CollectionFieldParams {
  /** The vault entry the value is stored as, such as `"PASSWORD"`. */
  entry: string;
  type: CollectionFieldType;
  /** Defaults to true. At least one field must be required. */
  required?: boolean;
}

export interface CreateCollectionLinkParams {
  /** 1-3 fields, each with its own entry and type. */
  fields: CollectionFieldParams[];
  /**
   * Origins the values may be filled into, as `https://host[:port]`; 1-20, on
   * sites your team is approved for.
   * Required when the vault doesn't have one of the entries yet. Entries it
   * has keep their origins.
   */
  allowedOrigins?: string[];
  /** 300-86400. Defaults to 1800. */
  expiresInSeconds?: number;
}

export interface CollectionLinkField {
  entry: string;
  /** A `CollectionFieldType`, typed as a string for values added later. */
  type: string;
  required: boolean;
  allowedOrigins: string[];
}

export type CollectionLinkStatus = "pending" | "completed" | "expired" | "revoked";

/** A hosted page where your user types a login into one of your vaults. It never has the values. */
export interface CollectionLink {
  id: string;
  vaultId: string;
  status: CollectionLinkStatus;
  fields: CollectionLinkField[];
  expiresAt: string;
  completedAt: string | null;
  createdAt: string;
}

export interface CreatedCollectionLink extends CollectionLink {
  /**
   * The page to send your user to, returned only here. Anyone who has it can
   * submit the form until it's used, so don't log it or give it to an LLM.
   */
  url: string;
}

export interface CollectionLinkListParams {
  page?: number;
  /** At most 100. */
  limit?: number;
}

export interface CollectionLinkListResponse {
  collectionLinks: CollectionLink[];
  totalCount: number;
  page: number;
  perPage: number;
}

export interface WaitForCollectionLinkOptions {
  /** Give up after this long. Defaults to waiting until the link is used, expires or is revoked. */
  timeoutMs?: number;
  /** Defaults to 2000. */
  pollIntervalMs?: number;
}
