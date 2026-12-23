import { HyperbrowserError } from "../error";
import { RuntimeConnection, RuntimeTransport } from "../sandbox/base";
import { SandboxFilesApi } from "../sandbox/files";
import { SandboxProcessHandle, SandboxProcessesApi } from "../sandbox/process";
import { SandboxTerminalApi } from "../sandbox/terminal";
import {
  SandboxExecOptions,
  SandboxExecParams,
  SandboxProcessResult,
  SandboxRuntimeSession,
} from "../types/sandbox";
import { SessionRuntimeDetail } from "../types/session";

const RUNTIME_SESSION_REFRESH_BUFFER_MS = 60_000;

export interface SessionRuntimeFetcher {
  readonly runtimeTimeout: number;
  readonly runtimeProxyOverride?: string;
  getRuntimeDetail(id: string): Promise<SessionRuntimeDetail>;
}

const isUnavailableStatus = (status: SessionRuntimeDetail["status"]): boolean =>
  status === "closed" || status === "close-error" || status === "error";

const unavailableRuntimeError = (sessionId: string): HyperbrowserError =>
  new HyperbrowserError(`Browser session ${sessionId} runtime is not available`, {
    statusCode: 409,
    code: "session_runtime_unavailable",
    retryable: false,
    service: "runtime",
  });

/**
 * Runtime handle for an eligible VM-backed browser session.
 * Reuses the sandbox runtime process, file, and terminal clients without
 * requiring sandbox-only resource metadata (`cpu`, `memoryMiB`, `diskMiB`,
 * `exposedPorts`, etc.).
 */
export class SessionRuntimeHandle {
  public readonly processes: SandboxProcessesApi;
  public readonly files: SandboxFilesApi;
  public readonly terminal: SandboxTerminalApi;
  public readonly pty: SandboxTerminalApi;
  private readonly transport: RuntimeTransport;
  private detail: SessionRuntimeDetail;
  private runtimeSession: SandboxRuntimeSession | null;

  constructor(
    private readonly service: SessionRuntimeFetcher,
    detail: SessionRuntimeDetail
  ) {
    this.detail = detail;
    this.runtimeSession = SessionRuntimeHandle.toRuntimeSession(detail);
    this.transport = new RuntimeTransport(
      (forceRefresh) => this.resolveRuntimeConnection(forceRefresh),
      service.runtimeTimeout,
      service.runtimeProxyOverride
    );
    this.processes = new SandboxProcessesApi(this.transport);
    this.files = new SandboxFilesApi(
      this.transport,
      () => this.resolveRuntimeSocketConnectionInfo(),
      service.runtimeProxyOverride
    );
    this.terminal = new SandboxTerminalApi(
      this.transport,
      () => this.resolveRuntimeSocketConnectionInfo(),
      service.runtimeProxyOverride
    );
    this.pty = this.terminal;
  }

  get id(): string {
    return this.detail.id;
  }

  get status(): SessionRuntimeDetail["status"] {
    return this.detail.status;
  }

  get region(): SessionRuntimeDetail["region"] {
    return this.detail.region;
  }

  get runtime(): SessionRuntimeDetail["runtime"] {
    return this.detail.runtime;
  }

  get tokenExpiresAt(): string | null {
    return this.detail.tokenExpiresAt;
  }

  get sessionUrl(): string {
    return this.detail.sessionUrl;
  }

  toJSON(): SessionRuntimeDetail {
    return {
      ...this.detail,
      runtime: { ...this.detail.runtime },
    };
  }

  async info(): Promise<SessionRuntimeDetail> {
    const detail = await this.service.getRuntimeDetail(this.id);
    this.hydrate(detail);
    return this.toJSON();
  }

  async refresh(): Promise<SessionRuntimeHandle> {
    await this.info();
    return this;
  }

  async connect(): Promise<SessionRuntimeHandle> {
    await this.ensureRuntimeSession(true);
    return this;
  }

  async createRuntimeSession(
    options: { forceRefresh?: boolean } = {}
  ): Promise<SandboxRuntimeSession> {
    const session = await this.ensureRuntimeSession(options.forceRefresh);
    return { ...session, runtime: { ...session.runtime } };
  }

  async exec(input: string, options?: SandboxExecOptions): Promise<SandboxProcessResult>;
  async exec(input: SandboxExecParams): Promise<SandboxProcessResult>;
  async exec(
    input: string | SandboxExecParams,
    options?: SandboxExecOptions
  ): Promise<SandboxProcessResult> {
    if (typeof input === "string") {
      return this.processes.exec(input, options);
    }

    return this.processes.exec(input);
  }

  async getProcess(processId: string): Promise<SandboxProcessHandle> {
    return this.processes.get(processId);
  }

  private hydrate(detail: SessionRuntimeDetail) {
    this.detail = detail;
    this.runtimeSession = SessionRuntimeHandle.toRuntimeSession(detail);
  }

  private async resolveRuntimeConnection(
    forceRefresh: boolean = false
  ): Promise<RuntimeConnection> {
    const session = await this.ensureRuntimeSession(forceRefresh);
    return {
      sandboxId: this.id,
      baseUrl: session.runtime.baseUrl,
      token: session.token,
    };
  }

  private async resolveRuntimeSocketConnectionInfo(): Promise<{
    sandboxId: string;
    baseUrl: string;
    token: string;
  }> {
    const session = await this.ensureRuntimeSession();
    return {
      sandboxId: this.id,
      baseUrl: session.runtime.baseUrl,
      token: session.token,
    };
  }

  private isRuntimeSessionExpiring(): boolean {
    if (!this.runtimeSession?.tokenExpiresAt) {
      return false;
    }

    const expiresAt = Date.parse(this.runtimeSession.tokenExpiresAt);
    if (Number.isNaN(expiresAt)) {
      return false;
    }

    return expiresAt - Date.now() <= RUNTIME_SESSION_REFRESH_BUFFER_MS;
  }

  private async ensureRuntimeSession(
    forceRefresh: boolean = false
  ): Promise<SandboxRuntimeSession> {
    this.assertRuntimeAvailable();

    if (!forceRefresh && this.runtimeSession && !this.isRuntimeSessionExpiring()) {
      return { ...this.runtimeSession, runtime: { ...this.runtimeSession.runtime } };
    }

    const detail = await this.service.getRuntimeDetail(this.id);
    this.hydrate(detail);

    if (!this.runtimeSession || isUnavailableStatus(this.detail.status)) {
      throw unavailableRuntimeError(this.id);
    }

    return { ...this.runtimeSession, runtime: { ...this.runtimeSession.runtime } };
  }

  private assertRuntimeAvailable() {
    if (isUnavailableStatus(this.detail.status)) {
      throw unavailableRuntimeError(this.id);
    }
  }

  private static toRuntimeSession(detail: SessionRuntimeDetail): SandboxRuntimeSession | null {
    if (!detail.token || !detail.runtime?.baseUrl) {
      return null;
    }

    return {
      sandboxId: detail.id,
      status: detail.status,
      region: detail.region,
      token: detail.token,
      tokenExpiresAt: detail.tokenExpiresAt,
      runtime: detail.runtime,
    };
  }
}
