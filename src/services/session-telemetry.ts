import { StringDecoder } from "string_decoder";
import { Response } from "node-fetch";
import { HyperbrowserError } from "../error";
import { retryDelay } from "../retry";
import {
  SessionConsoleLogListParams,
  SessionConsoleLogListResponse,
  SessionNetworkCallListParams,
  SessionNetworkCallListResponse,
  SessionTelemetryEnvelope,
  SessionTelemetryListParams,
  SessionTelemetryListResponse,
  SessionTelemetryStreamParams,
} from "../types/telemetry";
import { BaseService } from "./base";

/** @internal Shortened by tests. */
export const TELEMETRY_STREAM_TIMING = {
  retryMinMs: 1_000,
  retryMaxMs: 30_000,
  // The API writes at least every 15 seconds.
  idleMs: 45_000,
};
const MAX_FAILURES_IN_A_ROW = 10;

interface TelemetryFrame {
  seq: number;
  envelope?: SessionTelemetryEnvelope;
}

/**
 * Parses the stream's frames. Only a complete frame is returned: one that was
 * cut off must not move the point the stream resumes from.
 */
async function* readFrames(
  body: AsyncIterable<Buffer | string>,
  onChunk: () => void
): AsyncGenerator<TelemetryFrame> {
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let id: string | undefined;
  let data: string | undefined;
  for await (const chunk of body) {
    onChunk();
    buffer += decoder.write(Buffer.from(chunk));
    let start = 0;
    for (let end; (end = buffer.indexOf("\n", start)) >= 0; start = end + 1) {
      const line = buffer.slice(start, end).replace(/\r$/, "");
      if (line === "") {
        if (id !== undefined && /^\d+$/.test(id)) {
          yield { seq: Number(id), envelope: data === undefined ? undefined : JSON.parse(data) };
        }
        id = data = undefined;
      } else if (line.startsWith("id:")) {
        id = line.slice(3).trim();
      } else if (line.startsWith("data:")) {
        data = line.slice(5);
      }
    }
    buffer = buffer.slice(start);
  }
}

const canceled = (cause?: unknown) =>
  new HyperbrowserError("Telemetry stream canceled", {
    code: "request_aborted",
    service: "control",
    cause,
  });

/** Live events of sessions created with `telemetryStream: true`. */
export class SessionTelemetryService extends BaseService {
  /**
   * A session's events as they happen, until the session ends. Leaving the
   * loop closes the connection.
   *
   * Starts at new events; see `replay` and `lastEventId`. A session that has
   * already closed is replayed from its oldest event still kept.
   */
  async *stream(
    sessionId: string,
    params: SessionTelemetryStreamParams = {}
  ): AsyncGenerator<SessionTelemetryEnvelope, void, undefined> {
    const { signal, reconnect = true } = params;
    const path = `/session/${encodeURIComponent(sessionId)}/telemetry/stream`;
    let cursor = params.lastEventId;
    let connected = false;
    let failures = 0;

    for (;;) {
      if (signal?.aborted) throw canceled();
      const connection = new AbortController();
      const abort = () => connection.abort();
      signal?.addEventListener("abort", abort, { once: true });
      let idle: NodeJS.Timeout | undefined;
      let silent = false;
      let openedAt = Infinity;
      const startedFrom = cursor;
      const restartIdleTimer = () => {
        clearTimeout(idle);
        idle = setTimeout(() => {
          silent = true;
          abort();
        }, TELEMETRY_STREAM_TIMING.idleMs);
      };

      let failure: HyperbrowserError | undefined;
      let response: Response | undefined;
      try {
        restartIdleTimer();
        response = await this.send(
          path,
          { headers: { Accept: "text/event-stream" }, signal: connection.signal, timeout: 0 },
          {
            types: params.types,
            categories: params.categories,
            lastEventId: cursor,
            replay: cursor === undefined ? params.replay : undefined,
          }
        );
        openedAt = Date.now();
        // Without a position to resume from, reconnecting would skip what
        // happened in between.
        connected ||= cursor !== undefined || params.replay !== undefined;
        // Nothing further will come.
        if (response.status === 204) return;

        const body = response.body as unknown as AsyncIterable<Buffer>;
        for await (const frame of readFrames(body, restartIdleTimer)) {
          cursor = frame.seq;
          connected = true;
          if (frame.envelope) {
            // While the caller works, nothing is read.
            clearTimeout(idle);
            yield frame.envelope;
            if (signal?.aborted) throw canceled();
            restartIdleTimer();
          }
        }
      } catch (error) {
        if (signal?.aborted) throw canceled(error);
        if (silent) {
          failure = new HyperbrowserError("The API stopped sending on the telemetry stream", {
            code: "stream_idle_timeout",
            service: "control",
            retryable: true,
            cause: error,
          });
        } else if (error instanceof HyperbrowserError) {
          failure = error;
        } else {
          failure = this.transportError(error, path, undefined, response);
        }
        const refused =
          response === undefined &&
          failure.statusCode !== undefined &&
          failure.statusCode < 500 &&
          failure.statusCode !== 429;
        if (refused || !connected || !reconnect) throw failure;
      } finally {
        clearTimeout(idle);
        signal?.removeEventListener("abort", abort);
        connection.abort();
      }

      if (!reconnect) return;
      if (!connected) {
        throw new HyperbrowserError("The API closed the telemetry stream before it started", {
          service: "control",
          retryable: true,
        });
      }
      // A connection that brought nothing new and was dropped at once is a
      // failure too, even though the API repeats the cursor when it opens. One
      // that outlasted the idle timeout was kept alive by the API, unless it
      // then went silent.
      const lasted = !silent && Date.now() - openedAt >= TELEMETRY_STREAM_TIMING.idleMs;
      if (cursor !== startedFrom || lasted) failures = 0;
      failures += 1;
      if (failures > MAX_FAILURES_IN_A_ROW) {
        throw (
          failure ??
          new HyperbrowserError("The API keeps closing the telemetry stream", {
            service: "control",
            retryable: true,
          })
        );
      }
      await retryDelay(
        Math.min(
          TELEMETRY_STREAM_TIMING.retryMinMs * 2 ** (failures - 1),
          TELEMETRY_STREAM_TIMING.retryMaxMs
        ),
        signal
      );
    }
  }

  /** The session's most recent events, a page at a time. */
  async list(
    sessionId: string,
    params: SessionTelemetryListParams = {}
  ): Promise<SessionTelemetryListResponse> {
    return this.request(`/session/${encodeURIComponent(sessionId)}/telemetry/events`, undefined, {
      ...params,
    });
  }
}

// The API may send 64-bit integers as strings.
const withNumericTimestamps = <T extends { timestamp: number }>(records: T[]): T[] =>
  records.map((record) => ({ ...record, timestamp: Number(record.timestamp) }));

/** Console output of sessions created with `enableLogCapture`. */
export class SessionConsoleLogsService extends BaseService {
  async list(
    sessionId: string,
    params: SessionConsoleLogListParams = {}
  ): Promise<SessionConsoleLogListResponse> {
    const response = await this.request<SessionConsoleLogListResponse>(
      `/session/${encodeURIComponent(sessionId)}/console`,
      undefined,
      { ...params }
    );
    return {
      ...response,
      consoleLogs: withNumericTimestamps(response.consoleLogs),
      pages: withNumericTimestamps(response.pages),
    };
  }
}

/** Network calls of sessions created with `enableLogCapture`. */
export class SessionNetworkCallsService extends BaseService {
  async list(
    sessionId: string,
    params: SessionNetworkCallListParams = {}
  ): Promise<SessionNetworkCallListResponse> {
    const response = await this.request<SessionNetworkCallListResponse>(
      `/session/${encodeURIComponent(sessionId)}/network`,
      undefined,
      { ...params }
    );
    return {
      ...response,
      networkCalls: withNumericTimestamps(response.networkCalls),
      pages: withNumericTimestamps(response.pages),
    };
  }
}
