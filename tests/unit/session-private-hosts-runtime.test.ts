import { afterEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { Response } from "node-fetch";

const fetchMock = vi.fn();
vi.mock("node-fetch", async () => {
  const actual = await vi.importActual<typeof import("node-fetch")>("node-fetch");
  return { ...actual, default: (...args: unknown[]) => fetchMock(...args) };
});

import { HyperbrowserClient as Hyperbrowser, HyperbrowserError } from "../../src/client";
import { SessionRuntimeHandle } from "../../src/sandbox";
import type {
  CreateSessionParams,
  SessionDetail,
  SessionLaunchState,
  SessionRuntimeDetail,
} from "../../src/types";

const client = () => new Hyperbrowser({ apiKey: "test-key", baseUrl: "https://example.test" });
const respond = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const lastBody = () => JSON.parse(fetchMock.mock.lastCall![1].body);

const browserRuntimeFixture = (
  overrides: Partial<SessionRuntimeDetail> = {}
): SessionRuntimeDetail => ({
  id: "sess-123",
  teamId: "team-1",
  status: "active",
  startTime: 1700000000000,
  endTime: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  sessionUrl: "https://app.hyperbrowser.ai/sessions/sess-123",
  creditsUsed: null,
  region: "us-central",
  duration: 0,
  proxyBytesUsed: 0,
  runtime: {
    transport: "regional_proxy",
    host: "https://us-central.runtime.test",
    baseUrl: "https://us-central.runtime.test/sandbox/sess-123",
  },
  token: "rt-token-1",
  tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
  ...overrides,
});

afterEach(() => fetchMock.mockReset());

describe("privateHosts session creation", () => {
  test("serializes privateHosts on POST /api/session", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        respond({
          id: "sess-123",
          sandboxRuntimeToken: "rt-token-1",
        })
      )
    );

    const params = {
      privateHosts: [
        "internal.corp",
        "*.internal.corp",
        "10.0.0.5",
        "[fd00::1]",
        "10.0.0.0/8",
        "100.64.0.0/10",
        "fd00::/8",
        "internal.corp:8443",
        "[fd00::1]:8080",
      ],
    } satisfies CreateSessionParams;

    const session = await client().sessions.create(params);
    expect(fetchMock.mock.lastCall![0]).toBe("https://example.test/api/session");
    expect(fetchMock.mock.lastCall![1].method).toBe("POST");
    expect(lastBody()).toEqual(params);
    expect(session.sandboxRuntimeToken).toBe("rt-token-1");
  });

  test("passes privateHosts alongside proxyRoutes and through agent sessionOptions", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(respond({ id: "sess-123" })));
    const sdk = client();

    const params = {
      useProxy: true,
      proxyRoutes: [{ match: "public.example.com", proxy: "default" }],
      privateHosts: ["app.internal.corp", "10.20.0.0/16"],
    } satisfies CreateSessionParams;
    await sdk.sessions.create(params);
    expect(lastBody()).toEqual(params);

    fetchMock.mockImplementationOnce(() => Promise.resolve(respond({ jobId: "job-1" })));
    await sdk.agents.browserUse.start({
      task: "Open internal dashboard",
      sessionOptions: { privateHosts: ["dashboard.internal.corp"] },
    });
    expect(fetchMock.mock.lastCall![0]).toBe("https://example.test/api/task/browser-use");
    expect(lastBody().sessionOptions).toEqual({ privateHosts: ["dashboard.internal.corp"] });
  });

  test("public types expose privateHosts, sandboxRuntimeToken, and SessionRuntimeDetail", () => {
    expectTypeOf<CreateSessionParams["privateHosts"]>().toEqualTypeOf<string[] | undefined>();
    expectTypeOf<SessionLaunchState["privateHosts"]>().toEqualTypeOf<string[] | undefined>();
    expectTypeOf<SessionDetail["sandboxRuntimeToken"]>().toEqualTypeOf<string | undefined>();

    const runtimeDetail = browserRuntimeFixture();
    expectTypeOf(runtimeDetail).toMatchTypeOf<SessionRuntimeDetail>();
    expect(runtimeDetail).not.toHaveProperty("cpu");
    expect(runtimeDetail).not.toHaveProperty("memoryMiB");
    expect(runtimeDetail).not.toHaveProperty("diskMiB");
    expect(runtimeDetail).not.toHaveProperty("exposedPorts");
  });
});

describe("browser-session runtime connection", () => {
  test("getRuntimeDetail fetches GET /api/sandbox/:id and normalizes fields", async () => {
    fetchMock.mockResolvedValueOnce(
      respond({
        ...browserRuntimeFixture(),
        startTime: "1700000000000",
        proxyBytesUsed: "42",
        creditsUsed: "1.5",
      })
    );

    const detail = await client().sessions.getRuntimeDetail("sess-123");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("https://example.test/api/sandbox/sess-123");
    expect(detail.startTime).toBe(1700000000000);
    expect(detail.proxyBytesUsed).toBe(42);
    expect(detail.creditsUsed).toBe(1.5);
    expect(detail.runtime.baseUrl).toBe("https://us-central.runtime.test/sandbox/sess-123");
    expect(detail.token).toBe("rt-token-1");
  });

  test("connectRuntime fetches runtime detail once and returns a SessionRuntimeHandle", async () => {
    fetchMock.mockResolvedValueOnce(respond(browserRuntimeFixture()));

    const runtime = await client().sessions.connectRuntime("sess-123");
    expect(runtime).toBeInstanceOf(SessionRuntimeHandle);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(runtime.id).toBe("sess-123");
    expect(runtime.status).toBe("active");
    expect(runtime.region).toBe("us-central");
    expect(runtime.sessionUrl).toBe("https://app.hyperbrowser.ai/sessions/sess-123");
    expect(runtime.runtime.baseUrl).toBe("https://us-central.runtime.test/sandbox/sess-123");
    expect(runtime.processes).toBeDefined();
    expect(runtime.files).toBeDefined();
    expect(runtime.terminal).toBeDefined();
    expect(runtime.pty).toBe(runtime.terminal);

    const snapshot = runtime.toJSON();
    expect(snapshot.id).toBe("sess-123");
    expect(snapshot.runtime).toEqual(runtime.runtime);
  });

  test("connectRuntime rejects closed sessions or missing tokens with 409", async () => {
    fetchMock.mockResolvedValueOnce(
      respond(browserRuntimeFixture({ status: "closed", token: null }))
    );

    await expect(client().sessions.connectRuntime("sess-123")).rejects.toMatchObject({
      statusCode: 409,
      code: "session_runtime_unavailable",
      service: "runtime",
    });

    fetchMock.mockResolvedValueOnce(respond(browserRuntimeFixture({ token: null })));

    await expect(client().sessions.connectRuntime("sess-123")).rejects.toMatchObject({
      statusCode: 409,
      code: "session_runtime_unavailable",
      service: "runtime",
    });
  });

  test("connectRuntime propagates control API eligibility errors (400/403/404/409)", async () => {
    for (const [status, message] of [
      [400, "Sandbox runtime is only available for VM-backed browser sessions"],
      [403, "Sandbox runtime is not available for this browser session."],
      [404, "Sandbox not found"],
      [409, "Browser session sandbox runtime is unavailable"],
    ] as const) {
      fetchMock.mockResolvedValueOnce(respond({ error: message }, status));
      await expect(client().sessions.connectRuntime("sess-123")).rejects.toThrow(HyperbrowserError);
    }
  });

  test("attachRuntime and expiring token refresh call GET /api/sandbox/:id", async () => {
    const sdk = client();
    const expiringDetail = browserRuntimeFixture({
      token: "stale-token",
      tokenExpiresAt: new Date(Date.now() + 10_000).toISOString(),
    });
    const runtime = sdk.sessions.attachRuntime(expiringDetail);
    expect(fetchMock).not.toHaveBeenCalled();

    const freshExpiry = new Date(Date.now() + 3600_000).toISOString();
    fetchMock.mockResolvedValueOnce(
      respond(browserRuntimeFixture({ token: "fresh-token", tokenExpiresAt: freshExpiry }))
    );

    const session = await runtime.createRuntimeSession();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(session.token).toBe("fresh-token");
    expect(runtime.tokenExpiresAt).toBe(freshExpiry);

    // Subsequent call within validity window reuses cached token without refetching.
    const cached = await runtime.createRuntimeSession();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cached.token).toBe("fresh-token");

    // Explicit refresh / connect refetches.
    fetchMock.mockResolvedValueOnce(
      respond(browserRuntimeFixture({ token: "refreshed-token", tokenExpiresAt: freshExpiry }))
    );
    await runtime.refresh();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((await runtime.createRuntimeSession()).token).toBe("refreshed-token");
  });
});
