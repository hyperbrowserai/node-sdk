import { afterEach, describe, expect, test, vi } from "vitest";
import { Response } from "node-fetch";

const fetchMock = vi.fn();
vi.mock("node-fetch", async () => {
  const actual = await vi.importActual<typeof import("node-fetch")>("node-fetch");
  return { ...actual, default: (...args: unknown[]) => fetchMock(...args) };
});
vi.mock("../../src/retry", async () => {
  const actual = await vi.importActual<typeof import("../../src/retry")>("../../src/retry");
  return { ...actual, retryDelay: vi.fn().mockResolvedValue(undefined) };
});

import { retryDelay } from "../../src/retry";
import { SandboxesService } from "../../src/services/sandboxes";

const answer = (status: number, body: unknown, retryAfter?: string) =>
  new Response(JSON.stringify(body), {
    status,
    headers: retryAfter ? { "retry-after": retryAfter } : {},
  });
const starting = () =>
  answer(429, { code: "SPOT_WORKERS_STARTING", message: "starting", retryable: true }, "5");
const created = () =>
  answer(200, { id: "sbx", status: "active", region: "us-central-spot", token: null });
const service = () => new SandboxesService("key", "https://api.example.com", 30_000);
const params = { imageName: "node" };

afterEach(() => {
  fetchMock.mockReset();
  vi.mocked(retryDelay).mockClear();
});

describe("creating while no Spot worker has room", () => {
  test("waits as long as the API asks, then returns the sandbox", async () => {
    fetchMock
      .mockResolvedValueOnce(starting())
      .mockResolvedValueOnce(starting())
      .mockResolvedValueOnce(created());
    const sandbox = await service().create(params);
    expect(sandbox.id).toBe("sbx");
    const pauses = vi.mocked(retryDelay).mock.calls.map(([ms]) => ms);
    expect(pauses).toHaveLength(2);
    // Never sooner than asked, because the API counts who waits.
    for (const ms of pauses) {
      expect(ms).toBeGreaterThanOrEqual(5_000);
      expect(ms).toBeLessThanOrEqual(6_250);
    }
    // Only a create that waited gets more time to answer.
    expect(fetchMock.mock.calls.map(([, init]) => init.timeout)).toEqual([30_000, 120_000, 120_000]);
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual(params);
  });

  test("gives up in time and keeps the reason", async () => {
    fetchMock.mockImplementation(async () => starting());
    for (const maxWaitMs of [0, 4_000]) {
      await expect(service().create(params, { maxWaitMs })).rejects.toMatchObject({
        code: "SPOT_WORKERS_STARTING",
        retryAfterMs: 5_000,
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(retryDelay).not.toHaveBeenCalled();
  });

  test.each([
    ["session limit", 429, { message: "Maximum number of active sessions (10) reached" }, undefined],
    ["request rate limit", 429, { message: "Too many requests" }, "5"],
    ["retryable without Retry-After", 429, { code: "OTHER", message: "x", retryable: true }, undefined],
    ["unsupported image", 409, { code: "SPOT_IMAGE_UNSUPPORTED", message: "x", retryable: false }, "5"],
    ["unconfirmed start", 503, { code: "SANDBOX_LAUNCH_UNCONFIRMED", message: "x", retryable: false }, "5"],
  ])("does not repeat: %s", async (_name, status, body, retryAfter) => {
    fetchMock.mockResolvedValueOnce(answer(status, body, retryAfter));
    await expect(service().create(params)).rejects.toMatchObject({ statusCode: status });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("stops waiting when the caller aborts", async () => {
    const real = await vi.importActual<typeof import("../../src/retry")>("../../src/retry");
    vi.mocked(retryDelay).mockImplementationOnce(real.retryDelay);
    fetchMock.mockImplementation(async () => starting());
    const controller = new AbortController();
    const create = service().create(params, { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expect(create).rejects.toMatchObject({ code: "request_aborted" });
    await expect(service().create(params, { signal: controller.signal })).rejects.toMatchObject({
      code: "request_aborted",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("a start from a snapshot takes the same options", async () => {
    fetchMock.mockImplementation(async () => starting());
    const controller = new AbortController();
    controller.abort();
    const start = (options: { maxWaitMs?: number; signal?: AbortSignal }) =>
      service().startFromSnapshot({ snapshotName: "saved" }, options);
    await expect(start({ maxWaitMs: 0 })).rejects.toMatchObject({ code: "SPOT_WORKERS_STARTING" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(start({ signal: controller.signal })).rejects.toMatchObject({
      code: "request_aborted",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("does not create a sandbox when it wakes up too late", async () => {
    fetchMock.mockResolvedValueOnce(starting());
    const now = vi.spyOn(Date, "now");
    vi.mocked(retryDelay).mockImplementationOnce(async () => {
      now.mockReturnValue(performance.timeOrigin + performance.now() + 3_600_000);
    });
    await expect(service().create(params)).rejects.toMatchObject({ code: "SPOT_WORKERS_STARTING" });
    now.mockRestore();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("repeats the same request even if the caller changes its arrays", async () => {
    const denyOut = ["10.0.0.0/8"];
    fetchMock.mockResolvedValueOnce(starting()).mockResolvedValueOnce(created());
    vi.mocked(retryDelay).mockImplementationOnce(async () => {
      denyOut.length = 0;
    });
    await service().create({ ...params, denyOut });
    const [first, second] = fetchMock.mock.calls.map(([, init]) => init.body);
    expect(second).toBe(first);
    expect(JSON.parse(second).denyOut).toEqual(["10.0.0.0/8"]);
  });

  test.each([NaN, -1, "2000"])("refuses maxWaitMs %s", async (maxWaitMs) => {
    await expect(
      service().create(params, { maxWaitMs: maxWaitMs as number })
    ).rejects.toThrow("maxWaitMs");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
