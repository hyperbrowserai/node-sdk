/** Collection and validation of the receiver's command event stream. */

import { performance } from "perf_hooks";
import { StringDecoder } from "string_decoder";
import { HyperbrowserError } from "../error";
import { SandboxProcessOutputEvent, SandboxProcessResult } from "../types/sandbox";
import { RuntimeParams, RuntimeSSEEvent } from "./base";

export const DEFAULT_MAX_PROCESS_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * How long to keep trying to resume a broken output stream. A sandbox that
 * moves to another machine can be away for a few minutes.
 */
export const STREAM_RESUME = {
  windowMs: 5 * 60 * 1000,
  firstDelayMs: 250,
  maxDelayMs: 5000,
  /**
   * A quiet command's stream carries only pings, every 15 seconds. Once a stream
   * has worked for this long, a later break counts as a new one.
   */
  healthyMs: 10_000,
};
const RESUMABLE_STATUS_CODES = new Set([429, 502, 503, 504]);

/** The stream ended cleanly, but without the command's completion event. */
export class StreamEnded extends Error {}

/** A connection that failed or broke, as node-fetch and Node's sockets report it. */
const isTransportError = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  const { name, type, code } = error as Error & { type?: string; code?: string };
  return (
    name === "AbortError" || // Our own timeout for the headers.
    type === "system" ||
    /^(E[A-Z]+|HPE_\w+|ERR_SSL_\w+|ERR_STREAM_PREMATURE_CLOSE)$/.test(code ?? "")
  );
};

/** Whether an error of the stream itself, not of its contents, may pass. */
const isResumable = (error: unknown): boolean => {
  if (error instanceof StreamEnded) return true;
  if (!(error instanceof HyperbrowserError)) return isTransportError(error);
  if (error.code === "request_aborted") return false;
  return (
    error.code === "stream_idle_timeout" ||
    RESUMABLE_STATUS_CODES.has(error.statusCode ?? 0) ||
    isTransportError(error.cause)
  );
};

/**
 * Decides whether and when to reopen a command's output stream. Reopening only
 * reads: it never starts the command again.
 */
export class StreamResume {
  private brokenSince: number | null = null;
  private attempts = 0;
  private opened: number | null = null;

  progress(): void {
    this.brokenSince = null;
    this.attempts = 0;
  }

  /** The stream delivered something, if only its headers or a ping. */
  received(): void {
    const now = performance.now();
    this.opened ??= now;
    if (now - this.opened >= STREAM_RESUME.healthyMs) this.progress();
  }

  /** Milliseconds to wait before the next attempt, or null to give up. */
  delay(error: unknown): number | null {
    this.opened = null;
    if (!isResumable(error)) return null;
    const now = performance.now();
    this.brokenSince ??= now;
    if (now - this.brokenSince >= STREAM_RESUME.windowMs) return null;
    const delay = STREAM_RESUME.firstDelayMs * 2 ** Math.min(this.attempts, 10);
    this.attempts += 1;
    return Math.min(delay, STREAM_RESUME.maxDelayMs);
  }
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

type OutputStream = "stdout" | "stderr" | "system";

interface RawOutputEvent {
  seq: number;
  stream: OutputStream;
  data: string;
  encoding?: string;
  timestamp: number;
}

export interface RawProcessResult extends Partial<SandboxProcessResult> {
  id: string;
  status: SandboxProcessResult["status"];
  exit_code?: number | null;
  stdout: string;
  stderr: string;
  started_at: number;
  completed_at?: number | null;
  error?: string | null;
  output_truncated?: boolean;
  last_seq?: number | null;
}

export const normalizeProcessResult = (result: RawProcessResult): SandboxProcessResult => ({
  id: result.id,
  status: result.status,
  exitCode: result.exit_code !== undefined ? result.exit_code : result.exitCode,
  stdout: result.stdout,
  stderr: result.stderr,
  startedAt: result.started_at ?? result.startedAt!,
  completedAt: result.completed_at !== undefined ? result.completed_at : result.completedAt,
  error: result.error,
  outputTruncated: result.output_truncated,
  lastSeq: result.last_seq,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export class ProcessOutput {
  size = 0;
  seq = 0;
  private resumed = false;
  private lastFailure: HyperbrowserError | null = null;
  readonly events: SandboxProcessOutputEvent[] = [];
  result: SandboxProcessResult | null = null;
  error: HyperbrowserError | null = null;
  private readonly chunks: { stdout: string[]; stderr: string[] } = { stdout: [], stderr: [] };
  private readonly decoders: Record<OutputStream, StringDecoder> = {
    stdout: new StringDecoder("utf8"),
    stderr: new StringDecoder("utf8"),
    system: new StringDecoder("utf8"),
  };

  constructor(
    readonly processId: string,
    readonly maxBytes: number
  ) {}

  failure(
    message: string,
    code = "incomplete_output",
    details: Record<string, number> = {},
    cause?: unknown
  ): HyperbrowserError {
    this.lastFailure = new HyperbrowserError(message, {
      code,
      service: "runtime",
      retryable: false,
      details: { process_id: this.processId, last_seq: this.seq, ...details },
      cause,
    });
    return this.lastFailure;
  }

  /** Where to read the output that has not arrived yet. */
  resumeRequest(): { path: string; params: RuntimeParams } {
    this.resumed = true;
    return {
      path: `/sandbox/processes/${this.processId}/stream`,
      params: { from_seq: this.seq + 1, encoding: "base64" },
    };
  }

  /** The error to report once the stream cannot be resumed. */
  streamFailure(error: unknown): HyperbrowserError {
    const known = error instanceof HyperbrowserError ? error : null;
    // Either the output itself is wrong, not the stream, or the caller canceled.
    if (known !== null && (known === this.lastFailure || known.code === "request_aborted")) {
      return known;
    }
    let reason = error instanceof Error ? error.message : String(error);
    reason = reason.replace(/^\[Hyperbrowser\]: /, "");
    if (known?.code === "replay_window_expired") {
      reason = "the sandbox no longer has the missing output";
    }
    return this.failure(`Command output stream was interrupted: ${reason}`, undefined, {}, error);
  }

  consume(event: RuntimeSSEEvent): void {
    if (event.event === "output") {
      this.consumeOutput(event.data);
      return;
    }
    if (event.event === "done") {
      this.consumeDone(event.data);
      return;
    }
    if (event.event === "error") {
      const data = isRecord(event.data) ? event.data : {};
      throw this.failure(
        String(data.error ?? "Command stream failed"),
        typeof data.code === "string" ? data.code : "incomplete_output"
      );
    }
  }

  private decodePayload(data: RawOutputEvent): Buffer {
    if (data.encoding === "base64") {
      const text = data.data;
      if (text.length % 4 !== 0 || !BASE64_PATTERN.test(text)) {
        throw this.failure("Command output contains invalid base64 data");
      }
      return Buffer.from(text, "base64");
    }
    if (this.resumed && (data.data.startsWith("\ufffd") || data.data.endsWith("\ufffd"))) {
      // Older sandboxes replay each chunk as text, which loses a character that
      // was split between two chunks.
      throw this.failure("Command output could not be resumed exactly");
    }
    return Buffer.from(data.data, "utf8");
  }

  private consumeOutput(payload: unknown): void {
    if (!isRecord(payload)) {
      throw this.failure("Command output event is malformed");
    }
    const data = payload as unknown as RawOutputEvent;
    if (data.seq !== this.seq + 1) {
      throw this.failure("Command output contains a sequence gap");
    }
    const stream = data.stream;
    if (!Object.prototype.hasOwnProperty.call(this.decoders, stream)) {
      throw this.failure("Unknown command output stream");
    }
    const raw = this.decodePayload(data);
    this.size += raw.length;
    if (this.size > this.maxBytes) {
      throw this.failure(
        `Command output exceeds maxOutputBytes (${this.size} bytes received, limit ${this.maxBytes}); increase the collection limit or disconnect a detached process`,
        "output_limit_exceeded",
        { max_output_bytes: this.maxBytes, received_bytes: this.size }
      );
    }
    this.seq = data.seq;
    const text = this.decoders[stream].write(raw);
    this.chunks[stream === "stdout" ? "stdout" : "stderr"].push(text);
    this.events.push({ type: stream, seq: this.seq, data: text, timestamp: data.timestamp });
  }

  private consumeDone(payload: unknown): void {
    if (!isRecord(payload)) {
      throw this.failure("Command completion event is malformed");
    }
    const data = payload as unknown as RawProcessResult;
    if (data.last_seq !== this.seq || data.output_truncated) {
      throw this.failure("Receiver reported incomplete command output");
    }
    for (const stream of Object.keys(this.decoders) as OutputStream[]) {
      this.chunks[stream === "stdout" ? "stdout" : "stderr"].push(this.decoders[stream].end());
    }
    this.result = normalizeProcessResult({
      ...data,
      stdout: this.chunks.stdout.join(""),
      stderr: this.chunks.stderr.join(""),
    });
  }
}

export const validateOutputLimit = (value: unknown): void => {
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new HyperbrowserError("maxOutputBytes must be a positive integer");
  }
};
