import { afterEach, expect, expectTypeOf, test, vi } from "vitest";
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

import { HyperbrowserClient as Hyperbrowser } from "../../src/client";
import type { SessionDetail, VideoRecording } from "../../src/types";

const recordings = new Hyperbrowser({
  apiKey: "test-key",
  baseUrl: "https://example.test",
  timeout: 1000,
}).sessions.videoRecordings;
const base = "https://example.test/api/session/a%2Fb/video-recordings";
const recording: VideoRecording = {
  id: "rec",
  sessionId: "a/b",
  name: "checkout",
  scope: "on_demand",
  status: "recording",
  frameRate: 10,
  maxDurationSeconds: null,
  recordAudio: false,
  startedAt: "2026-12-25T00:00:00.000Z",
  stoppedAt: null,
  stopReason: null,
  durationMs: null,
  sizeBytes: null,
  recordingUrl: null,
  error: null,
  errorCode: null,
  markers: [],
};
const respond = (body: unknown, status = 200) =>
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
const lastCall = () => {
  const [url, init] = fetchMock.mock.lastCall!;
  return { url, method: init.method ?? "GET", body: init.body && JSON.parse(init.body) };
};

afterEach(() => {
  vi.useRealTimers();
  fetchMock.mockReset();
});

test("starts with and without options", async () => {
  respond(recording, 201);
  expect(await recordings.start("a/b")).toEqual(recording);
  expect(lastCall()).toEqual({ url: base, method: "POST", body: {} });

  const params = {
    name: "checkout",
    frameRate: 5,
    maxDurationSeconds: 60,
    markAgentSteps: false,
    recordAudio: true,
  };
  respond(recording, 201);
  await recordings.start("a/b", params);
  expect(lastCall().body).toEqual(params);
  // Longer than the client's own timeout, because starting takes a while.
  expect(fetchMock.mock.lastCall![1].timeout).toBe(30_000);
});

test("stops, gets, lists, marks and deletes", async () => {
  respond({ ...recording, status: "processing", stopReason: "requested" });
  expect((await recordings.stop("a/b", "rec")).status).toBe("processing");
  expect(lastCall()).toEqual({ url: `${base}/rec/stop`, method: "POST", body: undefined });

  respond(recording);
  expect(await recordings.get("a/b", "rec")).toEqual(recording);
  expect(lastCall()).toMatchObject({ url: `${base}/rec`, method: "GET" });

  respond({ recordings: [recording] });
  expect((await recordings.list("a/b")).recordings).toEqual([recording]);
  expect(lastCall()).toMatchObject({ url: base, method: "GET" });

  const marker = { id: "m", name: "Paid", offsetMs: 1200, createdAt: recording.startedAt };
  respond(marker, 201);
  expect(await recordings.addMarker("a/b", "rec", { name: "Paid" })).toEqual(marker);
  expect(lastCall()).toEqual({
    url: `${base}/rec/markers`,
    method: "POST",
    body: { name: "Paid" },
  });

  fetchMock.mockResolvedValueOnce(new Response(undefined, { status: 204 }));
  expect(await recordings.delete("a/b", "rec")).toBeUndefined();
  expect(lastCall()).toMatchObject({ url: `${base}/rec`, method: "DELETE" });
});

test("downloads the bytes unchanged, and retries like any other read", async () => {
  const bytes = Buffer.from([0, 255, 128, 10, 13]);
  respond({ message: "busy" }, 503);
  fetchMock.mockResolvedValueOnce(new Response(bytes));
  const file = await recordings.download("a/b", "rec");
  expect(Buffer.from(file)).toEqual(bytes);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(lastCall().url).toBe(`${base}/rec/download`);
});

test("reports the API's code, and never repeats a start", async () => {
  respond({ message: "Two are running", code: "recording_limit_reached" }, 409);
  await expect(recordings.start("a/b")).rejects.toMatchObject({
    name: "HyperbrowserError",
    statusCode: 409,
    code: "recording_limit_reached",
  });
  respond({ message: "Try again", code: "recording_unavailable" }, 503);
  await expect(recordings.start("a/b")).rejects.toMatchObject({ code: "recording_unavailable" });
  expect(fetchMock).toHaveBeenCalledTimes(2);
  respond({ message: "Not saved yet", code: "recording_not_ready" }, 409);
  await expect(recordings.download("a/b", "rec")).rejects.toMatchObject({
    code: "recording_not_ready",
  });
});

test("waits until a recording is saved, or says how far it got", async () => {
  vi.useFakeTimers();
  respond(recording);
  respond({ ...recording, status: "processing" });
  respond({ ...recording, status: "completed", recordingUrl: "https://example.test/a.mp4" });
  const saved = recordings.waitUntilComplete("a/b", "rec");
  await vi.advanceTimersByTimeAsync(2000);
  expect((await saved).recordingUrl).toBe("https://example.test/a.mp4");

  respond({ ...recording, status: "failed", errorCode: "no_video" });
  expect((await recordings.waitUntilComplete("a/b", "rec")).errorCode).toBe("no_video");

  fetchMock.mockImplementation(async () => new Response(JSON.stringify(recording)));
  const late = expect(
    recordings.waitUntilComplete("a/b", "rec", { timeoutMs: 2500, pollIntervalMs: 1000 })
  ).rejects.toThrow("Recording rec was not saved within 2500 ms (status: recording)");
  await vi.advanceTimersByTimeAsync(2500);
  await late;
});

test("a wait ends on time when a request hangs", async () => {
  vi.useFakeTimers();
  respond({ ...recording, status: "processing" });
  fetchMock.mockImplementation(
    (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        const abort = () => reject(new Error("aborted"));
        if (signal.aborted) abort();
        signal.addEventListener("abort", abort);
      })
  );
  const late = expect(
    recordings.waitUntilComplete("a/b", "rec", { timeoutMs: 2500 })
  ).rejects.toThrow("Recording rec was not saved within 2500 ms (status: processing)");
  await vi.advanceTimersByTimeAsync(3500);
  await late;
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

test("a session names its own recording", () => {
  expectTypeOf<SessionDetail["videoRecordingId"]>().toEqualTypeOf<string | null | undefined>();
});
