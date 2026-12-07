import type https from "node:https";
import WebSocket from "ws";
import { RuntimeTransport } from "./base";
import { AsyncEventQueue, openRuntimeWebSocket, toWebSocketUrl } from "./ws";
import {
  SandboxTerminalCreateParams,
  SandboxTerminalEvent,
  SandboxTerminalKillParams,
  SandboxTerminalOutputChunk,
  SandboxTerminalStatus,
  SandboxTerminalWaitParams,
} from "../types/sandbox";

interface PTYStatusResponse {
  pty: RawPTYStatus;
}

interface RawPTYStatus {
  id: string;
  command: string;
  args?: string[] | null;
  cwd: string;
  pid?: number | null;
  running: boolean;
  exitCode?: number | null;
  error?: string | null;
  timedOut?: boolean;
  rows: number;
  cols: number;
  startedAt: number;
  finishedAt?: number | null;
  output?: RawPTYOutput[];
}

interface RawPTYOutput {
  seq: number;
  data: string;
  timestamp: number;
}

interface RuntimeConnectionInfo {
  sandboxId: string;
  baseUrl: string;
  token: string;
}

const DEFAULT_TERMINAL_KILL_WAIT_MS = 5_000;

const normalizeTerminalOutputChunk = (output: RawPTYOutput): SandboxTerminalOutputChunk => {
  const raw = Buffer.from(output.data, "base64");
  return {
    seq: output.seq,
    data: raw.toString("utf8"),
    raw,
    timestamp: output.timestamp,
  };
};

const cloneTerminalStatus = (status: SandboxTerminalStatus): SandboxTerminalStatus => ({
  ...status,
  output: status.output?.map((chunk) => ({
    ...chunk,
    raw: Buffer.from(chunk.raw),
  })),
});

const normalizeTerminalStatus = (pty: RawPTYStatus): SandboxTerminalStatus => ({
  id: pty.id,
  command: pty.command,
  args: pty.args,
  cwd: pty.cwd,
  pid: pty.pid,
  running: pty.running,
  exitCode: pty.exitCode,
  error: pty.error,
  timedOut: pty.timedOut,
  rows: pty.rows,
  cols: pty.cols,
  startedAt: pty.startedAt,
  finishedAt: pty.finishedAt,
  output: pty.output?.map(normalizeTerminalOutputChunk),
});

export class SandboxTerminalConnection {
  private readonly eventsQueue = new AsyncEventQueue<SandboxTerminalEvent>();

  constructor(private readonly ws: WebSocket) {
    ws.on("message", (data) => {
      try {
        const parsed = JSON.parse(data.toString()) as
          | {
              type: "output";
              seq: number;
              data: string;
              timestamp: number;
            }
          | {
              type: "exit";
              status: RawPTYStatus;
            };

        if (parsed.type === "output") {
          const output = normalizeTerminalOutputChunk(parsed);
          this.eventsQueue.push({
            type: "output",
            ...output,
          });
          return;
        }

        if (parsed.type === "exit") {
          this.eventsQueue.push({
            type: "exit",
            status: normalizeTerminalStatus(parsed.status),
          });
        }
      } catch (error) {
        this.eventsQueue.fail(error);
      }
    });

    ws.on("close", () => {
      this.eventsQueue.close();
    });

    ws.on("error", (error) => {
      this.eventsQueue.fail(error);
    });
  }

  events(): AsyncIterable<SandboxTerminalEvent> {
    return this.eventsQueue;
  }

  async write(data: string | Uint8Array): Promise<void> {
    const payload =
      typeof data === "string"
        ? {
            type: "input",
            data,
          }
        : {
            type: "input",
            data: Buffer.from(data).toString("base64"),
            encoding: "base64",
          };

    await this.send(payload);
  }

  async resize(rows: number, cols: number): Promise<void> {
    await this.send({
      type: "resize",
      rows,
      cols,
    });
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSING || this.ws.readyState === WebSocket.CLOSED) {
      return;
    }

    await new Promise<void>((resolve) => {
      this.ws.once("close", () => resolve());
      this.ws.close();
    });
  }

  private async send(payload: Record<string, unknown>): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.ws.send(JSON.stringify(payload), (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
}

export class SandboxTerminalHandle {
  constructor(
    private readonly transport: RuntimeTransport,
    private readonly getConnectionInfo: () => Promise<RuntimeConnectionInfo>,
    private status: SandboxTerminalStatus,
    private readonly runtimeProxyOverride?: string,
    private readonly httpsAgent?: https.Agent
  ) {}

  get id(): string {
    return this.status.id;
  }

  get current(): SandboxTerminalStatus {
    return cloneTerminalStatus(this.status);
  }

  toJSON(): SandboxTerminalStatus {
    return cloneTerminalStatus(this.status);
  }

  async refresh(includeOutput: boolean = false): Promise<SandboxTerminalHandle> {
    const response = await this.transport.requestJSON<PTYStatusResponse>(
      `/sandbox/pty/${this.id}`,
      undefined,
      includeOutput ? { includeOutput: true } : undefined
    );
    this.status = normalizeTerminalStatus(response.pty);
    return this;
  }

  async wait(params: SandboxTerminalWaitParams = {}): Promise<SandboxTerminalStatus> {
    const response = await this.transport.requestJSON<PTYStatusResponse>(
      `/sandbox/pty/${this.id}/wait`,
      {
        method: "POST",
        body: JSON.stringify({
          timeoutMs: params.timeoutMs,
          includeOutput: params.includeOutput,
        }),
        headers: {
          "content-type": "application/json",
        },
      }
    );
    this.status = normalizeTerminalStatus(response.pty);
    return this.current;
  }

  async signal(signal?: string): Promise<SandboxTerminalStatus> {
    const response = await this.transport.requestJSON<PTYStatusResponse>(
      `/sandbox/pty/${this.id}/kill`,
      {
        method: "POST",
        body: JSON.stringify({ signal }),
        headers: {
          "content-type": "application/json",
        },
      }
    );
    this.status = normalizeTerminalStatus(response.pty);
    return this.current;
  }

  async kill(): Promise<SandboxTerminalStatus>;
  async kill(signal: string): Promise<SandboxTerminalStatus>;
  async kill(params: SandboxTerminalKillParams): Promise<SandboxTerminalStatus>;
  async kill(input?: string | SandboxTerminalKillParams): Promise<SandboxTerminalStatus> {
    const params = typeof input === "string" ? { signal: input } : (input ?? {});

    await this.signal(params.signal);
    return this.wait({
      timeoutMs: params.timeoutMs ?? DEFAULT_TERMINAL_KILL_WAIT_MS,
    });
  }

  async resize(rows: number, cols: number): Promise<SandboxTerminalStatus> {
    const response = await this.transport.requestJSON<PTYStatusResponse>(
      `/sandbox/pty/${this.id}/resize`,
      {
        method: "POST",
        body: JSON.stringify({ rows, cols }),
        headers: {
          "content-type": "application/json",
        },
      }
    );
    this.status = normalizeTerminalStatus(response.pty);
    return this.current;
  }

  async attach(cursor?: number | string): Promise<SandboxTerminalConnection> {
    const connectionInfo = await this.getConnectionInfo();
    const query = new URLSearchParams({
      sessionId: connectionInfo.sandboxId,
    });
    if (cursor !== undefined) {
      query.set("cursor", String(cursor));
    }
    const target = toWebSocketUrl(
      connectionInfo.baseUrl,
      `/sandbox/pty/${this.id}/ws?${query.toString()}`,
      this.runtimeProxyOverride
    );

    const headers: Record<string, string> = {
      Authorization: `Bearer ${connectionInfo.token}`,
    };
    if (target.hostHeader) {
      headers.Host = target.hostHeader;
    }

    const ws = await openRuntimeWebSocket(
      target,
      headers,
      this.httpsAgent ? { httpsAgent: this.httpsAgent } : undefined
    );

    const connection = new SandboxTerminalConnection(ws);
    ws.resume?.();
    return connection;
  }
}

export class SandboxTerminalApi {
  constructor(
    private readonly transport: RuntimeTransport,
    private readonly getConnectionInfo: () => Promise<RuntimeConnectionInfo>,
    private readonly runtimeProxyOverride?: string,
    private readonly httpsAgent?: https.Agent
  ) {}

  async create(params: SandboxTerminalCreateParams): Promise<SandboxTerminalHandle> {
    const response = await this.transport.requestJSON<PTYStatusResponse>("/sandbox/pty", {
      method: "POST",
      body: JSON.stringify(params),
      headers: {
        "content-type": "application/json",
      },
    });

    return new SandboxTerminalHandle(
      this.transport,
      this.getConnectionInfo,
      normalizeTerminalStatus(response.pty),
      this.runtimeProxyOverride,
      this.httpsAgent
    );
  }

  async get(id: string, includeOutput: boolean = false): Promise<SandboxTerminalHandle> {
    const response = await this.transport.requestJSON<PTYStatusResponse>(
      `/sandbox/pty/${id}`,
      undefined,
      includeOutput ? { includeOutput: true } : undefined
    );

    return new SandboxTerminalHandle(
      this.transport,
      this.getConnectionInfo,
      normalizeTerminalStatus(response.pty),
      this.runtimeProxyOverride,
      this.httpsAgent
    );
  }
}
