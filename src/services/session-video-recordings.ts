import type { RequestInit } from "node-fetch";
import { HyperbrowserError } from "../error";
import {
  AddVideoRecordingMarkerParams,
  ListVideoRecordingsResponse,
  StartVideoRecordingParams,
  VideoRecording,
  VideoRecordingMarker,
  WaitForVideoRecordingOptions,
} from "../types/session";
import { BaseService } from "./base";

/** Starting waits for the first frame. */
const MIN_REQUEST_TIMEOUT_MS = 30_000;
const MIN_DOWNLOAD_TIMEOUT_MS = 600_000;
/** Lets a wait's last poll, sent as time runs out, be answered. */
const LAST_POLL_GRACE_MS = 1_000;

/** Record any part of a browser session to an MP4, and mark moments in it. */
export class SessionVideoRecordingsService extends BaseService {
  private path(sessionId: string, recordingId?: string): string {
    const base = `/session/${encodeURIComponent(sessionId)}/video-recordings`;
    return recordingId === undefined ? base : `${base}/${encodeURIComponent(recordingId)}`;
  }

  private send<T>(path: string, method: string, body?: object): Promise<T> {
    return this.request<T>(path, {
      method,
      body: body && JSON.stringify(body),
      timeout: Math.max(this.timeout, MIN_REQUEST_TIMEOUT_MS),
    });
  }

  /**
   * Start a recording. It runs until it is stopped, reaches
   * `maxDurationSeconds`, or the session ends, and is saved in each case. Not
   * retried automatically: a lost response may mean that it started.
   */
  async start(sessionId: string, params: StartVideoRecordingParams = {}): Promise<VideoRecording> {
    return this.send(this.path(sessionId), "POST", params);
  }

  /**
   * Stop a recording and save it. Returns while the MP4 is being saved; use
   * `waitUntilComplete` to wait for it. Stopping it again is harmless.
   */
  async stop(sessionId: string, recordingId: string): Promise<VideoRecording> {
    return this.send(`${this.path(sessionId, recordingId)}/stop`, "POST");
  }

  /** Get a recording with its markers and, once completed, a link to the MP4. */
  async get(sessionId: string, recordingId: string): Promise<VideoRecording> {
    return this.request(this.path(sessionId, recordingId));
  }

  /** List the session's recordings, newest first. */
  async list(sessionId: string): Promise<ListVideoRecordingsResponse> {
    return this.request(this.path(sessionId));
  }

  /**
   * Name this moment of a running recording. Markers become chapters of an
   * on-demand recording's MP4. Pass the session's `videoRecordingId` to mark
   * the whole-session video.
   */
  async addMarker(
    sessionId: string,
    recordingId: string,
    params: AddVideoRecordingMarkerParams
  ): Promise<VideoRecordingMarker> {
    return this.send(`${this.path(sessionId, recordingId)}/markers`, "POST", params);
  }

  /** Download a completed recording's MP4. */
  async download(sessionId: string, recordingId: string): Promise<ArrayBuffer> {
    return this.requestBytes(`${this.path(sessionId, recordingId)}/download`, {
      timeout: Math.max(this.timeout, MIN_DOWNLOAD_TIMEOUT_MS),
    });
  }

  /** Delete a saved recording and its markers. The whole-session video can't be deleted here. */
  async delete(sessionId: string, recordingId: string): Promise<void> {
    await this.send(this.path(sessionId, recordingId), "DELETE");
  }

  /**
   * Wait for a stopped recording to be saved. Resolves when its status is
   * `completed` or `failed`, so check which; throws when `timeoutMs` passes
   * first.
   */
  async waitUntilComplete(
    sessionId: string,
    recordingId: string,
    { timeoutMs = 120_000, pollIntervalMs = 1_000 }: WaitForVideoRecordingOptions = {}
  ): Promise<VideoRecording> {
    const late = `Recording ${recordingId} was not saved within ${timeoutMs} ms`;
    let status = "unknown";
    const deadline = Date.now() + timeoutMs;
    // A slow request, or its retries, must not outlast the wait by much.
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), timeoutMs + LAST_POLL_GRACE_MS);
    try {
      for (;;) {
        const recording = await this.request<VideoRecording>(this.path(sessionId, recordingId), {
          signal: controller.signal as RequestInit["signal"],
        });
        status = recording.status;
        if (status === "completed" || status === "failed") {
          return recording;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new HyperbrowserError(`${late} (status: ${status})`);
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remaining)));
      }
    } catch (cause) {
      if (controller.signal.aborted) {
        throw new HyperbrowserError(`${late} (status: ${status})`, { cause });
      }
      throw cause;
    } finally {
      clearTimeout(abortTimer);
    }
  }
}
