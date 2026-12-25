/** The input a collection link's page shows. A `"totp"` field takes an authenticator setup key. */
export type CollectionFieldType = "text" | "email" | "password" | "totp";

export interface CollectionFieldParams {
  /** The vault entry the value is stored as, such as `"PASSWORD"`. */
  entry: string;
  type: CollectionFieldType;
  /** Shown above the input; at most 80 characters. */
  label?: string;
  /** Defaults to true. At least one field must be required. */
  required?: boolean;
}

export interface CreateCollectionLinkParams {
  /** 1-16 fields, each with its own entry. */
  fields: CollectionFieldParams[];
  /**
   * Origins the values may be filled into, as `scheme://host[:port]`; 1-20.
   * Required when the vault doesn't have one of the entries yet. Entries it
   * has keep their origins.
   */
  allowedOrigins?: string[];
  /** The site's name, shown on the page; at most 80 characters. */
  siteName?: string;
  /** 300-86400. Defaults to 1800. */
  expiresInSeconds?: number;
  /**
   * Where the page sends your user after submitting, with `linkId` and
   * `status` added to the query. Its origin must be one of your team's
   * redirect origins.
   */
  successUrl?: string;
  /** Where the page sends your user when the link can't be used. Same rules as `successUrl`. */
  errorUrl?: string;
}

export interface CollectionLinkField {
  entry: string;
  /** A `CollectionFieldType`, typed as a string for values added later. */
  type: string;
  label?: string;
  required: boolean;
  allowedOrigins: string[];
}

export type CollectionLinkStatus = "pending" | "completed" | "expired" | "revoked";

/** A hosted page where your user types a login into one of your vaults. It never has the values. */
export interface CollectionLink {
  id: string;
  vaultId: string;
  status: CollectionLinkStatus;
  siteName: string | null;
  fields: CollectionLinkField[];
  successUrl: string | null;
  errorUrl: string | null;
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
