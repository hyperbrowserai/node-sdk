import { readFile } from "node:fs/promises";
import fetch from "node-fetch";
import { HyperbrowserError } from "./error";
import { RETRYABLE_STATUS_CODES } from "./retry";

/** The `aud` that identity tokens must be issued for. */
const AUDIENCE = "https://api.hyperbrowser.ai";
const REFRESH_MARGIN_MS = 60_000;

/** An API key, or a source of current access tokens. */
export type Credential = string | { get(): Promise<string>; discard(): void };

export type GetIdentityToken = () => string | Promise<string>;

/** Reads a mounted token file, or asks GitHub Actions for a token. */
const getPlatformIdentityToken =
  (timeout: number): GetIdentityToken =>
  async () => {
    const file = process.env["HYPERBROWSER_IDENTITY_TOKEN_FILE"];
    if (file) return (await readFile(file, "utf8")).trim();

    const url = process.env["ACTIONS_ID_TOKEN_REQUEST_URL"];
    const token = process.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"];
    if (!url || !token) {
      throw new HyperbrowserError(
        "No identity token found. Pass getIdentityToken, set HYPERBROWSER_IDENTITY_TOKEN_FILE, or give the GitHub Actions job the id-token: write permission."
      );
    }
    const response = await fetch(`${url}&audience=${encodeURIComponent(AUDIENCE)}`, {
      headers: { Authorization: `Bearer ${token}` },
      timeout,
    });
    if (!response.ok) {
      throw new HyperbrowserError("GitHub Actions did not return an identity token", {
        statusCode: response.status,
        retryable: RETRYABLE_STATUS_CODES.has(response.status),
      });
    }
    return ((await response.json()) as { value: string }).value;
  };

/** Exchanges identity tokens for access tokens, and reuses each until it nears expiry. */
export const workloadIdentityCredential = (
  ruleId: string,
  baseUrl: string,
  timeout: number,
  getIdentityToken: GetIdentityToken = getPlatformIdentityToken(timeout)
): Credential => {
  let current: { accessToken: string; refreshAt: number } | undefined;
  let pending: Promise<string> | undefined;

  const exchange = async (): Promise<string> => {
    const response = await fetch(`${baseUrl}/api/workload-identity/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ruleId, identityToken: await getIdentityToken() }),
      timeout,
    });
    const body = await response.json().catch(() => undefined);
    if (!response.ok || !body?.accessToken) {
      throw new HyperbrowserError(
        body?.message ?? `Workload identity sign-in failed with status ${response.status}`,
        {
          statusCode: response.status,
          code: body?.error,
          retryable: RETRYABLE_STATUS_CODES.has(response.status),
          service: "control",
        }
      );
    }
    current = {
      accessToken: body.accessToken,
      refreshAt: Date.now() + body.expiresIn * 1000 - REFRESH_MARGIN_MS,
    };
    return current.accessToken;
  };

  return {
    get: async () => {
      if (current && Date.now() < current.refreshAt) return current.accessToken;
      // Requests made at the same time share one exchange.
      pending ??= exchange().finally(() => {
        pending = undefined;
      });
      return pending;
    },
    discard: () => {
      current = undefined;
    },
  };
};
