import { promises as fs, constants as fsConstants, Stats, createReadStream, ReadStream } from "fs";
import * as path from "path";
import FormData from "form-data";
import { RequestInit } from "node-fetch";
import {
  BasicResponse,
  CaptchaEvaluationParams,
  CaptchaEvaluationResponse,
  CreateSessionParams,
  CreateSessionSnapshotResponse,
  GetActiveSessionsCountResponse,
  GetSessionDownloadsUrlResponse,
  GetSessionRecordingUrlResponse,
  GetSessionVideoRecordingUrlResponse,
  Session,
  SessionDetail,
  SessionRuntimeDetail,
  SessionListParams,
  SessionListResponse,
  SessionRecording,
  UploadFileOptions,
  UploadFileResponse,
  SessionEventLogListParams,
  SessionEventLogListResponse,
  UpdateSessionProfileParams,
  UpdateSessionProxyParams,
  UpdateSessionScreenParams,
  UpdateSessionSolveCaptchasParams,
  UpdateSessionSolveCaptchasResponse,
  SessionGetParams,
} from "../types/session";
import { BaseService } from "./base";
import { optionalInteger, optionalNumber } from "./normalize";
import { SessionRuntimeHandle } from "./session-runtime";
import { WebMCPService } from "./webmcp";
import { CredentialsService } from "./credentials";
import { HyperbrowserError } from "../client";

export { SessionRuntimeHandle } from "./session-runtime";

const normalizeSessionRuntimeDetail = (detail: SessionRuntimeDetail): SessionRuntimeDetail => ({
  ...detail,
  startTime: optionalInteger(detail.startTime),
  endTime: optionalInteger(detail.endTime),
  proxyBytesUsed: optionalInteger(detail.proxyBytesUsed),
  creditsUsed: optionalNumber(detail.creditsUsed) ?? null,
  duration: optionalNumber(detail.duration) ?? 0,
  token: detail.token || null,
  tokenExpiresAt: detail.tokenExpiresAt || null,
});

const CAPTCHA_EVALUATION_REQUEST_TIMEOUT_MS = 185_000;

/**
 * Service for managing session event logs
 */
class SessionEventLogsService extends BaseService {
  /**
   * List event logs for a session
   * @param sessionId The ID of the session
   * @param params Optional parameters to filter the event logs
   */
  async list(
    sessionId: string,
    params: SessionEventLogListParams = {}
  ): Promise<SessionEventLogListResponse> {
    try {
      return await this.request<SessionEventLogListResponse>(
        `/session/${sessionId}/event-logs`,
        undefined,
        {
          ...params,
          types: params.types,
        }
      );
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError(`Failed to list event logs for session ${sessionId}`, undefined);
    }
  }
}

/**
 * Manages browser sessions. Methods that take a session ID also accept the name
 * the session was created with. A name means the active session that has it, or
 * else the latest one.
 */
export class SessionsService extends BaseService {
  public readonly eventLogs: SessionEventLogsService;
  public readonly webmcp: WebMCPService;
  public readonly credentials: CredentialsService;
  public readonly runtimeTimeout: number;
  public readonly runtimeProxyOverride?: string;

  constructor(apiKey: string, baseUrl: string, timeout: number, runtimeProxyOverride?: string) {
    super(apiKey, baseUrl, timeout);
    this.runtimeTimeout = timeout;
    this.runtimeProxyOverride = runtimeProxyOverride;
    this.eventLogs = new SessionEventLogsService(apiKey, baseUrl, timeout);
    this.webmcp = new WebMCPService(apiKey, baseUrl, timeout);
    this.credentials = new CredentialsService(apiKey, baseUrl, timeout);
  }

  /**
   * Create a new browser session
   * @param params Configuration parameters for the new session
   */
  async create(params?: CreateSessionParams): Promise<SessionDetail> {
    try {
      return await this.request<SessionDetail>("/session", {
        method: "POST",
        body: params ? JSON.stringify(params) : undefined,
      });
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError("Failed to create session", undefined);
    }
  }

  /**
   * Get details of an existing session
   * @param id The ID of the session to get
   */
  async get(id: string, params: SessionGetParams = {}): Promise<SessionDetail> {
    try {
      return await this.request<SessionDetail>(`/session/${id}`, undefined, {
        liveViewTtlSeconds: params.liveViewTtlSeconds,
      });
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError(`Failed to get session ${id}`, undefined);
    }
  }

  /**
   * Get runtime connection details for an eligible VM-backed browser session
   * via `GET /api/sandbox/:id`.
   * @param id The ID of the browser session
   */
  async getRuntimeDetail(id: string): Promise<SessionRuntimeDetail> {
    try {
      const detail = await this.request<SessionRuntimeDetail>(
        `/sandbox/${encodeURIComponent(id)}`
      );
      return normalizeSessionRuntimeDetail(detail);
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError(`Failed to get runtime for session ${id}`, undefined);
    }
  }

  /**
   * Attach a runtime handle to an already-fetched `SessionRuntimeDetail`.
   * @param detail Runtime details returned by `getRuntimeDetail`
   */
  attachRuntime(detail: SessionRuntimeDetail): SessionRuntimeHandle {
    return new SessionRuntimeHandle(this, normalizeSessionRuntimeDetail(detail));
  }

  /**
   * Connect to the runtime of an eligible VM-backed browser session so you can
   * run processes (including `runAs: "root"` for VPN/tunnel daemons) and access
   * files or terminals inside the session VM.
   * @param id The ID of the browser session
   */
  async connectRuntime(id: string): Promise<SessionRuntimeHandle> {
    const detail = await this.getRuntimeDetail(id);
    if (
      !detail.token ||
      !detail.runtime?.baseUrl ||
      detail.status === "closed" ||
      detail.status === "close-error" ||
      detail.status === "error"
    ) {
      throw new HyperbrowserError(`Browser session ${id} runtime is not available`, {
        statusCode: 409,
        code: "session_runtime_unavailable",
        retryable: false,
        service: "runtime",
      });
    }
    return new SessionRuntimeHandle(this, detail);
  }

  /**
   * Stop a running session
   * @param id The ID of the session to stop
   */
  async stop(id: string): Promise<BasicResponse> {
    try {
      return await this.request<BasicResponse>(`/session/${id}/stop`, {
        method: "PUT",
      });
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError(`Failed to stop session ${id}`, undefined);
    }
  }

  /**
   * Create a restorable snapshot from a running browser session.
   * @param id The ID of the session to snapshot
   */
  async createSnapshot(id: string): Promise<CreateSessionSnapshotResponse> {
    try {
      return await this.request<CreateSessionSnapshotResponse>(`/session/${id}/snapshot`, {
        method: "POST",
        body: JSON.stringify({}),
      });
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError(`Failed to create snapshot for session ${id}`, undefined);
    }
  }

  /**
   * Manually evaluate captchas in a running session.
   * @param id The ID of the session to evaluate
   * @param params Optional captcha evaluation parameters
   */
  async evaluateCaptcha(
    id: string,
    params: CaptchaEvaluationParams = {}
  ): Promise<CaptchaEvaluationResponse> {
    try {
      return await this.request<CaptchaEvaluationResponse>(`/session/${id}/captcha/evaluate`, {
        method: "POST",
        timeout: Math.max(this.timeout, CAPTCHA_EVALUATION_REQUEST_TIMEOUT_MS),
        body: JSON.stringify(params),
      });
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError(`Failed to evaluate captcha for session ${id}`, undefined);
    }
  }

  /**
   * List all sessions with optional filtering
   * @param params Optional parameters to filter the sessions
   */
  async list(params: SessionListParams = {}): Promise<SessionListResponse> {
    try {
      return await this.request<SessionListResponse>("/sessions", undefined, {
        status: params.status,
        name: params.name,
        tag: params.tag,
        page: params.page,
        limit: params.limit,
      });
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError("Failed to list sessions", undefined);
    }
  }

  /**
   * Replace all tags of a session. The session may have stopped already.
   * @param id The ID or name of the session
   * @param tags The new tags. Pass `{}` to remove them all
   */
  async updateTags(id: string, tags: Record<string, string>): Promise<Session> {
    try {
      return await this.request<Session>(`/session/${id}/tags`, {
        method: "PUT",
        body: JSON.stringify({ tags }),
      });
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError(`Failed to update tags of session ${id}`, undefined);
    }
  }

  /**
   * Get the recording of a session
   * @param id The ID of the session to get the recording from
   */
  async getRecording(id: string): Promise<SessionRecording[]> {
    try {
      return await this.request<SessionRecording[]>(`/session/${id}/recording`);
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError(`Failed to get recording for session ${id}`, undefined);
    }
  }

  /**
   * Get the recording URL of a session
   * @param id The ID of the session to get the recording URL from
   */
  async getRecordingURL(id: string): Promise<GetSessionRecordingUrlResponse> {
    try {
      return await this.request<GetSessionRecordingUrlResponse>(`/session/${id}/recording-url`);
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError(`Failed to get recording url for session ${id}`, undefined);
    }
  }

  /**
   * Get the video recording URL of a session
   * @param id The ID of the session to get the video recording URL from
   */
  async getVideoRecordingURL(id: string): Promise<GetSessionVideoRecordingUrlResponse> {
    try {
      return await this.request<GetSessionVideoRecordingUrlResponse>(
        `/session/${id}/video-recording-url`
      );
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError(`Failed to get video recording url for session ${id}`, undefined);
    }
  }

  /**
   * Get the downloads URL of a session
   * @param id The ID of the session to get the downloads URL from
   */
  async getDownloadsURL(id: string): Promise<GetSessionDownloadsUrlResponse> {
    try {
      return await this.request<GetSessionDownloadsUrlResponse>(`/session/${id}/downloads-url`);
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError(`Failed to get downloads url for session ${id}`, undefined);
    }
  }

  /**
   * Upload a file to the session
   * @param id The ID of the session to upload the file to
   * @param fileOptions Options for uploading a file
   * @param fileOptions.fileInput File path string, ReadStream, or Buffer containing the file data
   * @param fileOptions.fileName Optional name to use for the uploaded file. Required when fileInput is a Buffer
   */
  async uploadFile(id: string, fileOptions: UploadFileOptions): Promise<UploadFileResponse> {
    const { fileInput, fileName } = fileOptions;

    // Our own file stream, destroyed when the upload settles. A stream the
    // caller passes in stays theirs and is never destroyed here.
    let ownedStream: ReadStream | undefined;
    let sourceStream: NodeJS.ReadableStream | undefined;
    let streamError: HyperbrowserError | undefined;
    let rejectStreamError: ((error: HyperbrowserError) => void) | undefined;
    const streamFailure = new Promise<never>((_, reject) => {
      rejectStreamError = reject;
    });
    streamFailure.catch(() => {});
    // Aborts the in-flight request when the body fails, so the socket is not
    // held open until the request timeout.
    const controller = new AbortController();
    let readLabel = "";

    // form-data re-emits a source stream's "error" on the FormData, and
    // node-fetch pipes the body without an error listener, so an unlistened
    // FormData error is thrown as an uncaught exception. Every FormData body
    // therefore gets a listener, whatever the input type.
    const onStreamError = (error: Error) => {
      if (!streamError) {
        streamError = new HyperbrowserError(
          `Failed to read file ${readLabel}: ${error.message}`,
          undefined
        );
      }
      controller.abort();
      rejectStreamError?.(streamError);
    };
    const buildBody = (
      file: NodeJS.ReadableStream | Buffer,
      filename: string
    ): RequestInit => {
      const formData = new FormData();
      formData.on("error", onStreamError);
      if (!Buffer.isBuffer(file)) {
        sourceStream = file;
        file.on("error", onStreamError);
      }
      formData.append("file", file, { filename });
      return {
        method: "POST",
        body: formData,
        headers: formData.getHeaders(),
        signal: controller.signal,
      };
    };

    try {
      let fetchOptions: RequestInit;

      if (typeof fileInput === "string") {
        let stats: Stats;
        try {
          stats = await fs.stat(fileInput);
          await fs.access(fileInput, fsConstants.R_OK);
        } catch (error: any) {
          if (error.code === "ENOENT") {
            throw new HyperbrowserError(`File not found: ${fileInput}`, undefined);
          }
          if (error.code === "EACCES") {
            throw new HyperbrowserError(
              `Permission denied accessing file: ${fileInput}`,
              undefined
            );
          }
          throw new HyperbrowserError(
            `Failed to access file ${fileInput}: ${error.message}`,
            undefined
          );
        }

        if (!stats.isFile()) {
          throw new HyperbrowserError(`Path is not a file: ${fileInput}`, undefined);
        }

        readLabel = `at ${fileInput}`;
        ownedStream = createReadStream(fileInput);
        fetchOptions = buildBody(ownedStream, fileName || path.basename(fileInput));
      } else if (this.isReadableStream(fileInput)) {
        let tmpFileName = fileName || `file-${Date.now()}`;
        if (fileInput.path && typeof fileInput.path === "string" && !fileName) {
          tmpFileName = path.basename(fileInput.path);
        }

        readLabel = `stream ${tmpFileName}`;
        fetchOptions = buildBody(fileInput, tmpFileName);
      } else if (Buffer.isBuffer(fileInput)) {
        if (!fileName) {
          throw new HyperbrowserError("fileName is required when uploading Buffer data", undefined);
        }

        readLabel = `buffer ${fileName}`;
        fetchOptions = buildBody(fileInput, fileName);
      } else {
        throw new HyperbrowserError(
          "Unsupported file input type. Please provide a file path string, ReadStream, or Buffer.",
          undefined
        );
      }

      const requestPromise = this.request<UploadFileResponse>(
        `/session/${id}/uploads`,
        fetchOptions
      );
      requestPromise.catch(() => {});
      return await Promise.race([requestPromise, streamFailure]);
    } catch (error) {
      if (streamError) {
        throw streamError;
      }
      if (error instanceof HyperbrowserError) {
        throw error;
      }

      throw new HyperbrowserError(`Failed to upload file for session ${id}: ${error}`, undefined);
    } finally {
      if (sourceStream && sourceStream !== ownedStream) {
        sourceStream.removeListener("error", onStreamError);
      }
      ownedStream?.destroy();
    }
  }

  /**
   * Helper method to check if input is a readable stream
   */
  private isReadableStream(obj: any): obj is ReadStream {
    return (
      obj &&
      typeof obj === "object" &&
      typeof obj.read === "function" &&
      typeof obj.on === "function" &&
      obj.readable !== false
    );
  }

  /**
   * Get the number of active sessions
   */
  async getActiveSessionsCount(): Promise<GetActiveSessionsCountResponse> {
    try {
      return await this.request<GetActiveSessionsCountResponse>("/sessions/active-count");
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError("Failed to get active sessions count", undefined);
    }
  }

  /**
   * Extend the duration of a session
   * @param id The ID of the session to extend
   * @param durationMinutes The duration in minutes to extend the session by
   */
  async extendSession(id: string, durationMinutes: number): Promise<BasicResponse> {
    try {
      return await this.request<BasicResponse>(`/session/${id}/extend-session`, {
        method: "PUT",
        body: JSON.stringify({ durationMinutes }),
      });
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError(`Failed to extend session ${id}`, undefined);
    }
  }

  // primary
  async updateProfileParams(id: string, params: UpdateSessionProfileParams): Promise<BasicResponse>;
  // deprecated
  /** @deprecated Pass an UpdateSessionProfileParams object instead of a boolean. */
  async updateProfileParams(id: string, persistChanges: boolean): Promise<BasicResponse>;

  async updateProfileParams(
    id: string,
    paramsOrPersist: UpdateSessionProfileParams | boolean
  ): Promise<BasicResponse> {
    let params: UpdateSessionProfileParams;
    if (typeof paramsOrPersist === "boolean") {
      this.warnUpdateSessionProfileParamsBooleanDeprecated();
      params = {
        persistChanges: paramsOrPersist,
        // Legacy signature didn’t include this field; default to false.
        persistNetworkCache: undefined,
      };
    } else {
      params = paramsOrPersist;
    }

    try {
      return await this.request<BasicResponse>(`/session/${id}/update`, {
        method: "PUT",
        body: JSON.stringify({ type: "profile", params }),
      });
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError(`Failed to update profile for session ${id}`, undefined);
    }
  }

  async updateProxyParams(id: string, params: UpdateSessionProxyParams): Promise<BasicResponse> {
    try {
      return await this.request<BasicResponse>(`/session/${id}/update`, {
        method: "PUT",
        body: JSON.stringify({ type: "proxy", params }),
      });
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError(`Failed to update proxy for session ${id}`, undefined);
    }
  }

  async updateScreenSize(id: string, params: UpdateSessionScreenParams): Promise<BasicResponse> {
    try {
      return await this.request<BasicResponse>(`/session/${id}/update`, {
        method: "PUT",
        body: JSON.stringify({ type: "screen", params }),
      });
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError(`Failed to update screen for session ${id}`, undefined);
    }
  }

  /**
   * Start automatic captcha solving for a running session.
   * @param id The ID of the session to update
   * @param params Optional captcha solver parameters
   */
  async startCaptchaSolving(
    id: string,
    params: UpdateSessionSolveCaptchasParams = {}
  ): Promise<UpdateSessionSolveCaptchasResponse> {
    try {
      return await this.request<UpdateSessionSolveCaptchasResponse>(`/session/${id}/update`, {
        method: "PUT",
        body: JSON.stringify({
          type: "solveCaptchas",
          params: {
            enabled: true,
            ...params,
          },
        }),
      });
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError(`Failed to start captcha solving for session ${id}`, undefined);
    }
  }

  /**
   * Stop automatic captcha solving for a running session.
   * @param id The ID of the session to update
   */
  async stopCaptchaSolving(id: string): Promise<UpdateSessionSolveCaptchasResponse> {
    try {
      return await this.request<UpdateSessionSolveCaptchasResponse>(`/session/${id}/update`, {
        method: "PUT",
        body: JSON.stringify({
          type: "solveCaptchas",
          params: {
            enabled: false,
          },
        }),
      });
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError(`Failed to stop captcha solving for session ${id}`, undefined);
    }
  }

  private static hasWarnedUpdateSessionProfileParamsBooleanDeprecated = false;

  private warnUpdateSessionProfileParamsBooleanDeprecated(): void {
    if (SessionsService.hasWarnedUpdateSessionProfileParamsBooleanDeprecated) {
      return;
    }
    SessionsService.hasWarnedUpdateSessionProfileParamsBooleanDeprecated = true;
    console.warn(
      "[DEPRECATED] updateSessionProfileParams(id, boolean) will be removed; pass an UpdateSessionProfileParams object instead."
    );
  }
}
