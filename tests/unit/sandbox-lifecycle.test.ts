import { describe, expect, test, vi } from "vitest";
import { SandboxesService } from "../../src/services/sandboxes";

const wireSandboxDetail = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "sbx_123",
  teamId: "team_1",
  status: "active",
  endTime: null,
  startTime: 1_700_000_000_000,
  createdAt: "2026-03-12T00:00:00Z",
  updatedAt: "2026-03-12T00:00:01Z",
  closeReason: null,
  dataConsumed: 0,
  proxyDataConsumed: 0,
  usageType: "sandbox",
  jobId: null,
  launchState: null,
  creditsUsed: 0,
  region: "us",
  sessionUrl: "https://example.com/session",
  duration: 0,
  proxyBytesUsed: 0,
  vcpus: 2,
  memMiB: 2048,
  diskSizeMiB: 8192,
  timeoutMinutes: 60,
  expiresAt: 1_700_003_600_000,
  idleTimeoutMinutes: 15,
  onTimeout: "pause",
  pausedSnapshotId: null,
  network: { allowInternetAccess: true, allowOut: [], denyOut: [] },
  runtime: {
    transport: "regional_proxy",
    host: "https://runtime.example.com",
    baseUrl: "https://runtime.example.com/sandbox/sbx_123",
  },
  exposedPorts: [],
  token: "runtime-token",
  tokenExpiresAt: "2026-03-12T12:00:00Z",
  ...overrides,
});

describe("sandbox lifecycle timeouts, keepalive, pause, and resume", () => {
  test("create forwards idleTimeoutMinutes and onTimeout and exposes lifecycle getters", async () => {
    const service = new SandboxesService("test-key", "https://api.example.com", 30_000);
    const requestMock = vi
      .spyOn(
        service as unknown as {
          request: (path: string, init?: { method?: string; body?: string }) => Promise<unknown>;
        },
        "request"
      )
      .mockResolvedValue(wireSandboxDetail());

    const sandbox = await service.create({
      imageName: "node",
      timeoutMinutes: 60,
      idleTimeoutMinutes: 15,
      onTimeout: "pause",
    });

    const [path, init] = requestMock.mock.calls[0];
    expect(path).toBe("/sandbox");
    expect(JSON.parse(String(init?.body))).toMatchObject({
      imageName: "node",
      timeoutMinutes: 60,
      idleTimeoutMinutes: 15,
      onTimeout: "pause",
    });
    expect(sandbox.expiresAt).toBe(1_700_003_600_000);
    expect(sandbox.idleTimeoutMinutes).toBe(15);
    expect(sandbox.onTimeout).toBe("pause");
  });

  test("extendTimeout, setTimeout, setIdleTimeout, refreshActivity, pause, and resume call expected endpoints", async () => {
    const responses = [
      wireSandboxDetail(),
      {
        success: true,
        id: "sbx_123",
        timeoutMinutes: 90,
        expiresAt: 1_700_005_400_000,
        idleTimeoutMinutes: 15,
        lastActivityAt: 1_700_000_100_000,
      },
      {
        success: true,
        id: "sbx_123",
        timeoutMinutes: 120,
        expiresAt: 1_700_007_200_000,
        idleTimeoutMinutes: 15,
        lastActivityAt: 1_700_000_200_000,
      },
      {
        success: true,
        id: "sbx_123",
        timeoutMinutes: 120,
        expiresAt: 1_700_007_200_000,
        idleTimeoutMinutes: 30,
        lastActivityAt: 1_700_000_250_000,
      },
      {
        success: true,
        id: "sbx_123",
        lastActivityAt: 1_700_000_300_000,
        idleTimeoutMinutes: 30,
        idleExpiresAt: 1_700_002_100_000,
        expiresAt: 1_700_007_200_000,
      },
      {
        success: true,
        id: "sbx_123",
        snapshotId: "snap_abc",
        snapshotName: "sandbox-pause-sbx_123",
        status: "created",
      },
      wireSandboxDetail({ id: "sbx_456", timeoutMinutes: 120, idleTimeoutMinutes: 30 }),
    ];

    const service = new SandboxesService("test-key", "https://api.example.com", 30_000);
    const requestMock = vi
      .spyOn(
        service as unknown as {
          request: (path: string, init?: { method?: string; body?: string }) => Promise<unknown>;
        },
        "request"
      )
      .mockImplementation(() => Promise.resolve(responses.shift()));

    const sandbox = await service.create({ imageName: "node", timeoutMinutes: 60 });

    const ext = await sandbox.extendTimeout(30);
    expect(ext.timeoutMinutes).toBe(90);
    expect(sandbox.expiresAt).toBe(1_700_005_400_000);

    const setRes = await sandbox.setTimeout(120);
    expect(setRes.timeoutMinutes).toBe(120);

    const idleRes = await sandbox.setIdleTimeout(30);
    expect(idleRes.idleTimeoutMinutes).toBe(30);
    expect(sandbox.idleTimeoutMinutes).toBe(30);

    const keepalive = await sandbox.refreshActivity();
    expect(keepalive.idleExpiresAt).toBe(1_700_002_100_000);

    const paused = await sandbox.pause();
    expect(paused.snapshotId).toBe("snap_abc");
    expect(sandbox.pausedSnapshotId).toBe("snap_abc");

    const resumed = await service.resume("sbx_123", {
      timeoutMinutes: 120,
      idleTimeoutMinutes: 30,
    });
    expect(resumed.id).toBe("sbx_456");

    expect(requestMock.mock.calls.map(([path, init]) => `${init?.method} ${path}`)).toEqual([
      "POST /sandbox",
      "PATCH /sandbox/sbx_123/timeout",
      "PATCH /sandbox/sbx_123/timeout",
      "PATCH /sandbox/sbx_123/timeout",
      "POST /sandbox/sbx_123/keepalive",
      "POST /sandbox/sbx_123/pause",
      "POST /sandbox/sbx_123/resume",
    ]);
    expect(JSON.parse(String(requestMock.mock.calls[1]?.[1]?.body))).toEqual({
      durationMinutes: 30,
    });
    expect(JSON.parse(String(requestMock.mock.calls[2]?.[1]?.body))).toEqual({
      timeoutMinutes: 120,
    });
    expect(JSON.parse(String(requestMock.mock.calls[3]?.[1]?.body))).toEqual({
      idleTimeoutMinutes: 30,
    });
    expect(JSON.parse(String(requestMock.mock.calls[4]?.[1]?.body))).toEqual({});
    expect(JSON.parse(String(requestMock.mock.calls[5]?.[1]?.body))).toEqual({});
    expect(JSON.parse(String(requestMock.mock.calls[6]?.[1]?.body))).toEqual({
      timeoutMinutes: 120,
      idleTimeoutMinutes: 30,
    });
  });
});
