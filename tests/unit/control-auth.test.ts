import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Headers, Response } from "node-fetch";

const fetchMock = vi.fn();
vi.mock("node-fetch", async () => {
  const actual = await vi.importActual<typeof import("node-fetch")>("node-fetch");
  return { ...actual, default: (...args: unknown[]) => fetchMock(...args) };
});

import { ControlPlaneAuthManager } from "../../src/control-auth";
import { normalizeControlPlaneBaseUrl, resolveOAuthTokenUrl } from "../../src/control-auth-helpers";
import {
  buildRefreshedOAuthSession,
  loadOAuthSession,
  shouldUseOAuthSession,
  writeOAuthSessionAtomic,
} from "../../src/control-auth-session-store";
import { type OAuthSessionFile } from "../../src/control-auth-types";

const tempDirs: string[] = [];

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: new Headers({ "content-type": "application/json" }),
  });

const makeExpiry = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString();

const createTempSession = async (
  overrides: Partial<OAuthSessionFile> = {}
): Promise<{ dir: string; sessionPath: string; lockPath: string; session: OAuthSessionFile }> => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hb-control-auth-"));
  tempDirs.push(dir);
  const sessionPath = path.join(dir, "default.json");
  const lockPath = `${sessionPath}.refresh.lock`;
  const session: OAuthSessionFile = {
    version: 1,
    base_url: "https://api.hyperbrowser.ai",
    client_id: "hyperbrowser-cli",
    token_type: "Bearer",
    access_token: "expired-access",
    refresh_token: "old-refresh",
    expiry: makeExpiry(-5 * 60_000),
    scope: "cli",
    ...overrides,
  };
  await writeOAuthSessionAtomic(sessionPath, session);
  return { dir, sessionPath, lockPath, session };
};

afterEach(async () => {
  fetchMock.mockReset();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("resolveOAuthTokenUrl and normalizeControlPlaneBaseUrl", () => {
  test("resolves oauth/token against origin and preserves custom path prefixes", () => {
    expect(resolveOAuthTokenUrl("https://api.hyperbrowser.ai")).toBe(
      "https://api.hyperbrowser.ai/oauth/token"
    );
    expect(resolveOAuthTokenUrl("https://api.hyperbrowser.ai/api")).toBe(
      "https://api.hyperbrowser.ai/oauth/token"
    );
    expect(resolveOAuthTokenUrl("https://proxy.example.com/hb")).toBe(
      "https://proxy.example.com/hb/oauth/token"
    );
    expect(resolveOAuthTokenUrl("https://proxy.example.com/hb/")).toBe(
      "https://proxy.example.com/hb/oauth/token"
    );
    expect(resolveOAuthTokenUrl("https://proxy.example.com/hb/api")).toBe(
      "https://proxy.example.com/hb/oauth/token"
    );
    expect(resolveOAuthTokenUrl("https://proxy.example.com/a/b/c")).toBe(
      "https://proxy.example.com/a/b/c/oauth/token"
    );
  });

  test("normalizes trailing slashes and /api while rejecting queries, fragments, and invalid URLs", () => {
    expect(normalizeControlPlaneBaseUrl("https://proxy.example.com/hb/api/")).toBe(
      "https://proxy.example.com/hb"
    );
    expect(() => normalizeControlPlaneBaseUrl("not-a-url")).toThrow(
      /Invalid control-plane base URL/
    );
    expect(() => normalizeControlPlaneBaseUrl("https://proxy.example.com/hb?foo=1")).toThrow(
      /query or fragment/
    );
    expect(() => normalizeControlPlaneBaseUrl("https://proxy.example.com/hb#frag")).toThrow(
      /query or fragment/
    );
  });

  test("OAuth refresh sends token request to path-prefixed custom base URL", async () => {
    const baseUrl = "https://proxy.example.com/hb";
    const { sessionPath, lockPath } = await createTempSession({ base_url: baseUrl });
    const manager = new ControlPlaneAuthManager({
      kind: "oauth",
      profile: "default",
      sessionPath,
      lockPath,
      baseUrl,
      lockTimeoutMs: 5_000,
      lockPollIntervalMs: 10,
      lockStaleMs: 60_000,
    });

    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, {
          access_token: "fresh-access",
          refresh_token: "fresh-refresh",
          expires_in: 3600,
        })
      )
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));

    const response = await manager.fetch(`${baseUrl}/api/sessions`, { method: "GET" }, 5_000);
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe("https://proxy.example.com/hb/oauth/token");
    expect(fetchMock.mock.calls[1][0]).toBe("https://proxy.example.com/hb/api/sessions");
    expect(fetchMock.mock.calls[1][1].headers).toMatchObject({
      Authorization: "Bearer fresh-access",
    });
  });
});

describe("buildRefreshedOAuthSession and OAuth expiry handling", () => {
  test("omits stale expiry when refresh response omits expires_in and avoids repeated refreshes", async () => {
    const oldExpiry = makeExpiry(-5 * 60_000);
    const { sessionPath, lockPath } = await createTempSession({ expiry: oldExpiry });
    const manager = new ControlPlaneAuthManager({
      kind: "oauth",
      profile: "default",
      sessionPath,
      lockPath,
      baseUrl: "https://api.hyperbrowser.ai",
      lockTimeoutMs: 5_000,
      lockPollIntervalMs: 10,
      lockStaleMs: 60_000,
    });

    fetchMock
      .mockResolvedValueOnce(
        jsonResponse(200, {
          access_token: "no-expiry-access",
        })
      )
      .mockResolvedValueOnce(jsonResponse(200, { ok: 1 }))
      .mockResolvedValueOnce(jsonResponse(200, { ok: 2 }));

    const first = await manager.fetch("https://api.hyperbrowser.ai/api/sessions", {}, 5_000);
    expect(first.status).toBe(200);

    const saved = JSON.parse(await fs.readFile(sessionPath, "utf8")) as OAuthSessionFile;
    expect(saved.access_token).toBe("no-expiry-access");
    expect(saved.expiry).toBeUndefined();
    expect(shouldUseOAuthSession(saved, false)).toBe(true);

    // Second request must reuse the refreshed token without triggering another refresh.
    const second = await manager.fetch("https://api.hyperbrowser.ai/api/sessions", {}, 5_000);
    expect(second.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.hyperbrowser.ai/oauth/token");
    expect(fetchMock.mock.calls[2][0]).toBe("https://api.hyperbrowser.ai/api/sessions");
    expect(fetchMock.mock.calls[2][1].headers).toMatchObject({
      Authorization: "Bearer no-expiry-access",
    });
  });

  test("clears refresh_token_expiry when refresh_token is rotated without refresh_token_expires_in", () => {
    const previous: OAuthSessionFile = {
      version: 1,
      base_url: "https://api.hyperbrowser.ai",
      client_id: "hyperbrowser-cli",
      token_type: "Bearer",
      access_token: "expired-access",
      refresh_token: "old-refresh",
      expiry: makeExpiry(-5 * 60_000),
      refresh_token_expiry: makeExpiry(60_000),
    };

    const refreshed = buildRefreshedOAuthSession(previous, {
      access_token: "rotated-access",
      refresh_token: "rotated-refresh",
      expires_in: 3600,
    });

    expect(refreshed.refresh_token).toBe("rotated-refresh");
    expect(refreshed.refresh_token_expiry).toBeUndefined();
    expect(refreshed.expiry).toBeTruthy();
  });

  test("preserves previous refresh_token_expiry when refresh_token is not rotated", () => {
    const oldRefreshExpiry = makeExpiry(2 * 60 * 60_000);
    const previous: OAuthSessionFile = {
      version: 1,
      base_url: "https://api.hyperbrowser.ai",
      client_id: "hyperbrowser-cli",
      token_type: "Bearer",
      access_token: "expired-access",
      refresh_token: "same-refresh",
      expiry: makeExpiry(-5 * 60_000),
      refresh_token_expiry: oldRefreshExpiry,
    };

    const omittedRefresh = buildRefreshedOAuthSession(previous, {
      access_token: "refreshed-access",
      expires_in: 3600,
    });
    expect(omittedRefresh.refresh_token).toBe("same-refresh");
    expect(omittedRefresh.refresh_token_expiry).toBe(oldRefreshExpiry);

    const sameRefresh = buildRefreshedOAuthSession(previous, {
      access_token: "refreshed-access",
      refresh_token: "same-refresh",
      expires_in: 3600,
    });
    expect(sameRefresh.refresh_token).toBe("same-refresh");
    expect(sameRefresh.refresh_token_expiry).toBe(oldRefreshExpiry);
  });

  test("uses new refresh_token_expires_in when refresh_token is rotated", () => {
    const oldRefreshExpiry = makeExpiry(60_000);
    const previous: OAuthSessionFile = {
      version: 1,
      base_url: "https://api.hyperbrowser.ai",
      client_id: "hyperbrowser-cli",
      token_type: "Bearer",
      access_token: "expired-access",
      refresh_token: "old-refresh",
      expiry: makeExpiry(-5 * 60_000),
      refresh_token_expiry: oldRefreshExpiry,
    };

    const refreshed = buildRefreshedOAuthSession(previous, {
      access_token: "rotated-access",
      refresh_token: "rotated-refresh",
      expires_in: 3600,
      refresh_token_expires_in: 7200,
    });

    expect(refreshed.refresh_token).toBe("rotated-refresh");
    expect(refreshed.refresh_token_expiry).toBeTruthy();
    expect(refreshed.refresh_token_expiry).not.toBe(oldRefreshExpiry);
    expect(Date.parse(refreshed.refresh_token_expiry!)).toBeGreaterThan(Date.now() + 3600_000);
  });

  test("loadOAuthSession accepts empty/omitted expiry and rejects non-empty invalid expiry", async () => {
    const { sessionPath } = await createTempSession({ expiry: undefined });
    const loaded = await loadOAuthSession(sessionPath, "https://api.hyperbrowser.ai");
    expect(loaded.expiry).toBeUndefined();

    await fs.writeFile(
      sessionPath,
      JSON.stringify({
        version: 1,
        base_url: "https://api.hyperbrowser.ai",
        client_id: "hyperbrowser-cli",
        access_token: "tok",
        refresh_token: "ref",
        expiry: "not-a-timestamp",
      }),
      "utf8"
    );
    await expect(
      loadOAuthSession(sessionPath, "https://api.hyperbrowser.ai")
    ).rejects.toMatchObject({ code: "oauth_session_invalid" });
  });
});
