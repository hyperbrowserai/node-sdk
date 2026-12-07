import { Blob, Buffer } from "buffer";
import type https from "node:https";
import nodePath from "path";
import { ReadableStream } from "node:stream/web";
import WebSocket from "ws";
import { Readable } from "stream";
import { HyperbrowserError } from "../error";
import { RuntimeTransport } from "./base";
import { AsyncEventQueue, openRuntimeWebSocket, toWebSocketUrl } from "./ws";
import {
  SandboxFileUploadStream,
  SandboxFileUploadStreamOptions,
  SandboxFileDownloadStreamOptions,
  SandboxFileMoveParams,
  SandboxFileRenameOptions,
  SandboxFileWatchParams,
  SandboxFileWatchStatus,
  SandboxFileWatchEventsParams,
  SandboxFileWatchStreamEvent,
  SandboxFileChmodParams,
  SandboxFileChownParams,
  SandboxFileCopyParams,
  SandboxFileInfo,
  SandboxFileListOptions,
  SandboxFileMakeDirOptions,
  SandboxFileReadOptions,
  SandboxFileSystemEvent,
  SandboxFileSystemEventType,
  SandboxFileTransferResult,
  SandboxFileType,
  SandboxFileWriteData,
  SandboxFileWriteEntry,
  SandboxFileWriteInfo,
  SandboxFileBytesWriteOptions,
  SandboxFileTextWriteOptions,
  SandboxPresignFileParams,
  SandboxPresignedUrl,
  SandboxWatchDirOptions,
} from "../types/sandbox";

interface RawSandboxFileInfo {
  path: string;
  name: string;
  type: string;
  size: number;
  mode: number;
  permissions: string;
  owner: string;
  group: string;
  modifiedTime?: number;
  symlinkTarget?: string;
}

interface RawSandboxFileWriteInfo {
  path: string;
  name: string;
  type?: string;
}

interface FileListWireResponse {
  path: string;
  depth: number;
  entries: RawSandboxFileInfo[];
}

interface FileStatWireResponse {
  file: RawSandboxFileInfo;
}

interface FileReadWireResponse {
  content: string;
  encoding: "utf8" | "base64";
  bytesRead: number;
  truncated: boolean;
  contentType?: string;
}

interface FileWriteWireResponse {
  files: RawSandboxFileWriteInfo[];
}

interface FileMutationWireResponse {
  path: string;
  created?: boolean;
}

interface FileMoveCopyWireResponse {
  entry: RawSandboxFileInfo;
}

interface FileWatchStatusResponse {
  watch: SandboxFileWatchStatus;
}

interface RuntimeConnectionInfo {
  sandboxId: string;
  baseUrl: string;
  token: string;
}

const normalizeFileType = (value?: string): SandboxFileType | undefined => {
  if (!value) {
    return undefined;
  }
  return value === "dir" || value === "directory" ? "dir" : "file";
};

const normalizeFileInfo = (entry: RawSandboxFileInfo): SandboxFileInfo => ({
  path: entry.path,
  name: entry.name,
  type: normalizeFileType(entry.type) ?? "file",
  size: entry.size,
  mode: entry.mode,
  permissions: entry.permissions,
  owner: entry.owner,
  group: entry.group,
  modifiedTime: entry.modifiedTime === undefined ? undefined : new Date(entry.modifiedTime),
  symlinkTarget: entry.symlinkTarget,
});

const normalizeWriteInfo = (entry: RawSandboxFileWriteInfo): SandboxFileWriteInfo => ({
  path: entry.path,
  name: entry.name,
  type: normalizeFileType(entry.type),
});

const normalizeEventType = (operation: string): SandboxFileSystemEventType | null => {
  const lower = operation.toLowerCase();
  if (lower.includes("chmod")) {
    return "chmod";
  }
  if (lower.includes("create")) {
    return "create";
  }
  if (lower.includes("remove") || lower.includes("delete")) {
    return "remove";
  }
  if (lower.includes("rename")) {
    return "rename";
  }
  if (lower.includes("write")) {
    return "write";
  }
  return null;
};

const relativeWatchName = (root: string, absolutePath: string): string => {
  const relative = nodePath.relative(root, absolutePath);
  if (!relative || relative === ".") {
    return nodePath.basename(absolutePath);
  }
  return relative.split(nodePath.sep).join("/");
};

const isReadableStreamLike = (value: SandboxFileWriteData): value is ReadableStream<Uint8Array> => {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ReadableStream<Uint8Array>).getReader === "function"
  );
};

const toReadableStream = (buffer: Buffer): ReadableStream<Uint8Array> => {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(buffer);
      controller.close();
    },
  });
};

const bufferFromReadableStream = async (stream: ReadableStream<Uint8Array>): Promise<Buffer> => {
  const reader = stream.getReader();
  const chunks: Buffer[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value) {
      chunks.push(Buffer.from(value));
    }
  }
  return Buffer.concat(chunks);
};

const encodeBufferData = (
  buffer: Buffer,
  encoding: "utf8" | "base64"
): { data: string; encoding: "utf8" | "base64" } => {
  if (encoding === "utf8") {
    return {
      data: buffer.toString("utf8"),
      encoding,
    };
  }

  return {
    data: buffer.toString("base64"),
    encoding,
  };
};

const encodeWriteData = async (
  data: SandboxFileWriteData,
  encoding?: "utf8" | "base64"
): Promise<{ data: string; encoding: "utf8" | "base64" }> => {
  if (typeof data === "string") {
    const resolvedEncoding = encoding ?? "utf8";
    return {
      data,
      encoding: resolvedEncoding,
    };
  }

  if (Buffer.isBuffer(data)) {
    return encodeBufferData(data, encoding ?? "base64");
  }

  if (data instanceof Uint8Array) {
    return encodeBufferData(Buffer.from(data), encoding ?? "base64");
  }

  if (data instanceof ArrayBuffer) {
    return encodeBufferData(Buffer.from(data), encoding ?? "base64");
  }

  if (data instanceof Blob) {
    return encodeBufferData(Buffer.from(await data.arrayBuffer()), encoding ?? "base64");
  }

  if (isReadableStreamLike(data)) {
    return encodeBufferData(await bufferFromReadableStream(data), encoding ?? "base64");
  }

  throw new Error("Unsupported write data type");
};

export class SandboxFileWatchHandle {
  private readonly connections = new Set<WebSocket>();
  constructor(
    private readonly transport: RuntimeTransport,
    private readonly getConnectionInfo: () => Promise<RuntimeConnectionInfo>,
    private status: SandboxFileWatchStatus,
    private readonly runtimeProxyOverride?: string,
    private readonly httpsAgent?: https.Agent
  ) {}

  get id(): string {
    return this.status.id;
  }

  get path(): string {
    return this.status.path;
  }

  get current(): SandboxFileWatchStatus {
    return this.toJSON();
  }

  toJSON(): SandboxFileWatchStatus {
    return {
      ...this.status,
      ...(this.status.events ? { events: this.status.events.map((event) => ({ ...event })) } : {}),
    };
  }

  async refresh(includeEvents = false): Promise<this> {
    const response = await this.transport.requestJSON<FileWatchStatusResponse>(
      `/sandbox/files/watch/${encodeURIComponent(this.id)}`,
      undefined,
      includeEvents ? { includeEvents: true } : undefined
    );
    this.status = response.watch;
    return this;
  }

  async stop(): Promise<void> {
    try {
      await this.transport.requestJSON(`/sandbox/files/watch/${encodeURIComponent(this.id)}`, {
        method: "DELETE",
      });
    } catch (error) {
      if (!(error instanceof HyperbrowserError) || ![404, 409].includes(error.statusCode ?? 0))
        throw error;
    }
    this.status = { ...this.status, active: false, stoppedAt: this.status.stoppedAt || Date.now() };
    for (const socket of this.connections) socket.terminate();
  }

  async *events(
    options: SandboxFileWatchEventsParams = {}
  ): AsyncGenerator<SandboxFileWatchStreamEvent> {
    const { cursor, route = "ws", signal } = options;
    if (route !== "ws" && route !== "stream")
      throw new HyperbrowserError("Watch route must be ws or stream");
    if (signal?.aborted)
      throw new HyperbrowserError("Watch canceled", {
        code: "request_aborted",
        service: "runtime",
      });
    const connectionInfo = await this.getConnectionInfo();
    const target = toWebSocketUrl(
      connectionInfo.baseUrl,
      `/sandbox/files/watch/${encodeURIComponent(this.status.id)}/${route}?sessionId=${encodeURIComponent(
        connectionInfo.sandboxId
      )}${cursor !== undefined ? `&cursor=${encodeURIComponent(String(cursor))}` : ""}`,
      this.runtimeProxyOverride
    );

    const headers: Record<string, string> = {
      Authorization: `Bearer ${connectionInfo.token}`,
    };
    if (target.hostHeader) {
      headers.Host = target.hostHeader;
    }

    const ws = await openRuntimeWebSocket(target, headers, {
      signal,
      httpsAgent: this.httpsAgent,
    });
    this.connections.add(ws);
    const queue = new AsyncEventQueue<SandboxFileWatchStreamEvent>();
    const abort = () => {
      queue.fail(
        new HyperbrowserError("Watch canceled", { code: "request_aborted", service: "runtime" })
      );
      ws.terminate();
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();

    ws.on("message", (data) => {
      try {
        const parsed = JSON.parse(data.toString()) as
          | SandboxFileWatchStreamEvent
          | { error: string; code?: string };

        if ("error" in parsed) {
          queue.fail(
            new HyperbrowserError(parsed.error, {
              statusCode: 410,
              code: parsed.code,
              retryable: false,
              service: "runtime",
            })
          );
          return;
        }

        if (parsed.type === "event") {
          this.status = {
            ...this.status,
            // Receiver sequences start at 1; zero denotes an empty buffer.
            oldestSeq: this.status.oldestSeq || parsed.event.seq,
            lastSeq: Math.max(this.status.lastSeq ?? 0, parsed.event.seq),
          };
          queue.push(parsed);
          return;
        }

        this.status = parsed.status;
        queue.push({ type: "done", status: this.current });
        queue.close();
      } catch (error) {
        queue.fail(error);
      }
    });

    ws.on("close", () => queue.close());
    ws.on("error", (error) => queue.fail(error));
    ws.resume?.();

    try {
      for await (const event of queue) {
        yield event;
      }
    } finally {
      signal?.removeEventListener("abort", abort);
      this.connections.delete(ws);
      // terminate also releases peers which never acknowledge a close frame.
      if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
    }
  }
}

export class SandboxWatchDirHandle {
  private readonly runPromise: Promise<void>;
  private timeout?: NodeJS.Timeout;
  private stopRequested = false;
  private exitNotified = false;
  private invokingCallback = false;

  constructor(
    private readonly watch: SandboxFileWatchHandle,
    onEvent: (event: SandboxFileSystemEvent) => void | Promise<void>,
    private readonly onExit?: (error?: Error) => void | Promise<void>,
    timeoutMs?: number
  ) {
    if (timeoutMs !== undefined && timeoutMs > 0) {
      this.timeout = setTimeout(() => {
        void this.stop().catch(() => undefined);
      }, timeoutMs);
      this.timeout.unref?.();
    }
    this.runPromise = this.run(onEvent);
    // Callback failures must not become unhandled background rejections.
    this.runPromise.catch(() => undefined);
  }

  async stop(): Promise<void> {
    if (this.stopRequested) {
      return;
    }
    this.stopRequested = true;
    if (this.timeout) {
      clearTimeout(this.timeout);
      this.timeout = undefined;
    }
    await this.watch.stop();
    if (!this.invokingCallback) await this.runPromise.catch(() => undefined);
  }

  private async run(
    onEvent: (event: SandboxFileSystemEvent) => void | Promise<void>
  ): Promise<void> {
    let exitError: Error | undefined;
    try {
      for await (const message of this.watch.events()) {
        if (message.type === "done") break;
        const event = message.event;
        const type = normalizeEventType(event.op);
        if (!type) {
          continue;
        }
        this.invokingCallback = true;
        try {
          await onEvent({ type, name: relativeWatchName(this.watch.path, event.path) });
        } finally {
          this.invokingCallback = false;
        }
      }
    } catch (error) {
      exitError = error as Error;
    } finally {
      if (this.timeout) {
        clearTimeout(this.timeout);
        this.timeout = undefined;
      }
      if (!this.exitNotified) {
        this.exitNotified = true;
        this.invokingCallback = true;
        try {
          await this.onExit?.(exitError);
        } finally {
          this.invokingCallback = false;
        }
      }
    }
  }
}

export class SandboxFilesApi {
  constructor(
    private readonly transport: RuntimeTransport,
    private readonly getConnectionInfo: () => Promise<RuntimeConnectionInfo>,
    private readonly runtimeProxyOverride?: string,
    private readonly defaultRunAs?: string,
    private readonly httpsAgent?: https.Agent
  ) {}

  withRunAs(runAs?: string): SandboxFilesApi {
    const normalized = runAs?.trim();
    return new SandboxFilesApi(
      this.transport,
      this.getConnectionInfo,
      this.runtimeProxyOverride,
      normalized ? normalized : undefined,
      this.httpsAgent
    );
  }

  async exists(path: string): Promise<boolean> {
    try {
      await this.getInfo(path);
      return true;
    } catch (error: unknown) {
      if (error instanceof HyperbrowserError && error.statusCode === 404) {
        return false;
      }
      if (error instanceof Error && /not found|no such file|does not exist/i.test(error.message)) {
        return false;
      }
      throw error;
    }
  }

  async getInfo(path: string): Promise<SandboxFileInfo> {
    const response = await this.transport.requestJSON<FileStatWireResponse>(
      "/sandbox/files/stat",
      undefined,
      this.withRunAsQuery({ path })
    );
    return normalizeFileInfo(response.file);
  }

  async list(path: string, options: SandboxFileListOptions = {}): Promise<SandboxFileInfo[]> {
    if (options.depth !== undefined && options.depth < 1) {
      throw new Error("depth should be at least one");
    }

    const response = await this.transport.requestJSON<FileListWireResponse>(
      "/sandbox/files",
      undefined,
      this.withRunAsQuery({
        path,
        depth: options.depth ?? 1,
      })
    );

    return response.entries.map(normalizeFileInfo);
  }

  async read(path: string, options?: SandboxFileReadOptions & { format?: "text" }): Promise<string>;
  async read(path: string, options: SandboxFileReadOptions & { format: "bytes" }): Promise<Buffer>;
  async read(path: string, options: SandboxFileReadOptions & { format: "blob" }): Promise<Blob>;
  async read(
    path: string,
    options: SandboxFileReadOptions & { format: "stream" }
  ): Promise<ReadableStream<Uint8Array>>;
  async read(
    path: string,
    options: SandboxFileReadOptions = {}
  ): Promise<string | Buffer | Blob | ReadableStream<Uint8Array>> {
    const format = options.format ?? "text";
    if (format === "text") {
      const response = await this.readWire(path, options, "utf8");
      return response.content;
    }

    const response = await this.readWire(path, options, "base64");
    const bytes = Buffer.from(response.content, "base64");
    if (format === "bytes") {
      return bytes;
    }
    if (format === "blob") {
      return new Blob([bytes], {
        type: response.contentType || "application/octet-stream",
      });
    }
    return toReadableStream(bytes);
  }

  async readText(
    path: string,
    options: Omit<SandboxFileReadOptions, "format"> = {}
  ): Promise<string> {
    return this.read(path, { ...options, format: "text" });
  }

  async readBytes(
    path: string,
    options: Omit<SandboxFileReadOptions, "format"> = {}
  ): Promise<Buffer> {
    return this.read(path, { ...options, format: "bytes" });
  }

  async write(path: string, data: SandboxFileWriteData): Promise<SandboxFileWriteInfo>;
  async write(files: SandboxFileWriteEntry[]): Promise<SandboxFileWriteInfo[]>;
  async write(
    pathOrFiles: string | SandboxFileWriteEntry[],
    data?: SandboxFileWriteData
  ): Promise<SandboxFileWriteInfo | SandboxFileWriteInfo[]> {
    if (typeof pathOrFiles !== "string" && !Array.isArray(pathOrFiles)) {
      throw new Error("Path or files are required");
    }

    if (typeof pathOrFiles === "string" && data === undefined) {
      throw new Error("Path and data are required");
    }

    const files =
      typeof pathOrFiles === "string"
        ? [{ path: pathOrFiles, data: data as SandboxFileWriteData }]
        : pathOrFiles;

    if (files.length === 0) {
      return [];
    }

    const encodedFiles = await Promise.all(
      files.map(async (file) => {
        if (!file || typeof file.path !== "string" || file.path.length === 0) {
          throw new Error("Each write entry requires a path");
        }
        return {
          path: file.path,
          ...(await encodeWriteData(file.data, file.encoding)),
          append: file.append,
          mode: file.mode,
        };
      })
    );

    const response = await this.transport.requestJSON<FileWriteWireResponse>(
      "/sandbox/files/write",
      {
        method: "POST",
        body: this.withRunAsBody({ files: encodedFiles }),
        headers: {
          "content-type": "application/json",
        },
      }
    );

    const results = response.files.map(normalizeWriteInfo);
    return typeof pathOrFiles === "string" ? results[0]! : results;
  }

  async writeText(
    path: string,
    data: string,
    options: SandboxFileTextWriteOptions = {}
  ): Promise<SandboxFileWriteInfo> {
    return this.writeSingle(path, data, "utf8", options);
  }

  async writeBytes(
    path: string,
    data: Uint8Array,
    options: SandboxFileBytesWriteOptions = {}
  ): Promise<SandboxFileWriteInfo> {
    return this.writeSingle(path, Buffer.from(data).toString("base64"), "base64", options);
  }

  async upload(
    path: string,
    data: Buffer | Uint8Array | string
  ): Promise<SandboxFileTransferResult> {
    const body = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);

    const response = await this.transport.requestJSON<{
      bytesWritten: number;
      path: string;
    }>(
      "/sandbox/files/upload",
      {
        method: "PUT",
        body,
      },
      this.withRunAsQuery({ path })
    );

    return {
      path: response.path,
      bytesWritten: response.bytesWritten,
    };
  }

  async download(path: string): Promise<Buffer> {
    return this.transport.requestBuffer("/sandbox/files/download", undefined, {
      ...this.withRunAsQuery({ path }),
    });
  }

  async makeDir(path: string, options: SandboxFileMakeDirOptions = {}): Promise<boolean> {
    const response = await this.transport.requestJSON<FileMutationWireResponse>(
      "/sandbox/files/mkdir",
      {
        method: "POST",
        body: this.withRunAsBody({
          path,
          parents: options.parents,
          mode: options.mode,
        }),
        headers: {
          "content-type": "application/json",
        },
      }
    );

    return Boolean(response.created);
  }

  async rename(
    oldPath: string,
    newPath: string,
    options: SandboxFileRenameOptions = {}
  ): Promise<SandboxFileInfo> {
    const response = await this.transport.requestJSON<FileMoveCopyWireResponse>(
      "/sandbox/files/move",
      {
        method: "POST",
        body: this.withRunAsBody({
          from: oldPath,
          to: newPath,
          overwrite: options.overwrite,
        }),
        headers: {
          "content-type": "application/json",
        },
      }
    );

    return normalizeFileInfo(response.entry);
  }

  async remove(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    await this.transport.requestJSON<FileMutationWireResponse>("/sandbox/files/delete", {
      method: "POST",
      body: this.withRunAsBody({
        path,
        recursive: options.recursive,
      }),
      headers: {
        "content-type": "application/json",
      },
    });
  }

  async copy(params: SandboxFileCopyParams): Promise<SandboxFileInfo> {
    const response = await this.transport.requestJSON<FileMoveCopyWireResponse>(
      "/sandbox/files/copy",
      {
        method: "POST",
        body: this.withRunAsBody({
          from: params.source,
          to: params.destination,
          recursive: params.recursive,
          overwrite: params.overwrite,
        }),
        headers: {
          "content-type": "application/json",
        },
      }
    );

    return normalizeFileInfo(response.entry);
  }

  async chmod(params: SandboxFileChmodParams): Promise<void> {
    await this.transport.requestJSON<{ success: boolean }>("/sandbox/files/chmod", {
      method: "POST",
      body: this.withRunAsBody(params),
      headers: {
        "content-type": "application/json",
      },
    });
  }

  async chown(params: SandboxFileChownParams): Promise<void> {
    await this.transport.requestJSON<{ success: boolean }>("/sandbox/files/chown", {
      method: "POST",
      body: this.withRunAsBody(params),
      headers: {
        "content-type": "application/json",
      },
    });
  }

  async watchDir(
    path: string,
    onEvent: (event: SandboxFileSystemEvent) => void | Promise<void>,
    options: SandboxWatchDirOptions = {}
  ): Promise<SandboxWatchDirHandle> {
    const watch = await this.watch(path, options);
    return new SandboxWatchDirHandle(watch, onEvent, options.onExit, options.timeoutMs);
  }

  async watch(path: string, options: SandboxFileWatchParams = {}): Promise<SandboxFileWatchHandle> {
    const response = await this.transport.requestJSON<FileWatchStatusResponse>(
      "/sandbox/files/watch",
      {
        method: "POST",
        body: this.withRunAsBody({ path, recursive: options.recursive }),
        headers: { "content-type": "application/json" },
      }
    );
    return new SandboxFileWatchHandle(
      this.transport,
      this.getConnectionInfo,
      response.watch,
      this.runtimeProxyOverride,
      this.httpsAgent
    );
  }

  async getWatch(id: string, includeEvents = false): Promise<SandboxFileWatchHandle> {
    const response = await this.transport.requestJSON<FileWatchStatusResponse>(
      `/sandbox/files/watch/${encodeURIComponent(id)}`,
      undefined,
      includeEvents ? { includeEvents: true } : undefined
    );
    return new SandboxFileWatchHandle(
      this.transport,
      this.getConnectionInfo,
      response.watch,
      this.runtimeProxyOverride,
      this.httpsAgent
    );
  }

  stat(path: string): Promise<SandboxFileInfo> {
    return this.getInfo(path);
  }
  mkdir(path: string, options: SandboxFileMakeDirOptions = {}): Promise<boolean> {
    return this.makeDir(path, options);
  }
  move(params: SandboxFileMoveParams): Promise<SandboxFileInfo> {
    return this.rename(params.source, params.destination, params);
  }
  delete(path: string, options: { recursive?: boolean } = {}): Promise<void> {
    return this.remove(path, options);
  }

  /** Upload without buffering; the source is closed on completion, rejection or cancellation. */
  async uploadStream(
    path: string,
    source: SandboxFileUploadStream,
    options: SandboxFileUploadStreamOptions = {}
  ): Promise<SandboxFileTransferResult> {
    if (
      options.contentLength !== undefined &&
      (!Number.isSafeInteger(options.contentLength) || options.contentLength < 0)
    ) {
      throw new HyperbrowserError("contentLength must be a nonnegative safe integer");
    }
    const body = Readable.from(source, { objectMode: false, highWaterMark: 64 * 1024 });
    try {
      return await this.transport.requestJSON<SandboxFileTransferResult>(
        "/sandbox/files/upload",
        {
          method: "PUT",
          body,
          signal: options.signal,
          headers: {
            "content-type": "application/octet-stream",
            ...(options.contentLength !== undefined
              ? { "content-length": String(options.contentLength) }
              : {}),
          },
        },
        this.withRunAsQuery({ path })
      );
    } finally {
      body.destroy();
    }
  }

  /** Pull-based download; consume with for-await or Readable.from(). */
  downloadStream(
    path: string,
    options: SandboxFileDownloadStreamOptions = {}
  ): AsyncGenerator<Buffer> {
    return this.transport.streamBytes(
      "/sandbox/files/download",
      { signal: options.signal },
      this.withRunAsQuery({ path })
    );
  }

  async uploadUrl(
    path: string,
    options: Omit<SandboxPresignFileParams, "path"> = {}
  ): Promise<SandboxPresignedUrl> {
    return this.transport.requestJSON<SandboxPresignedUrl>("/sandbox/files/presign-upload", {
      method: "POST",
      body: this.withRunAsBody({
        path,
        expiresInSeconds: options.expiresInSeconds,
        oneTime: options.oneTime,
      }),
      headers: {
        "content-type": "application/json",
      },
    });
  }

  async downloadUrl(
    path: string,
    options: Omit<SandboxPresignFileParams, "path"> = {}
  ): Promise<SandboxPresignedUrl> {
    return this.transport.requestJSON<SandboxPresignedUrl>("/sandbox/files/presign-download", {
      method: "POST",
      body: this.withRunAsBody({
        path,
        expiresInSeconds: options.expiresInSeconds,
        oneTime: options.oneTime,
      }),
      headers: {
        "content-type": "application/json",
      },
    });
  }

  private async readWire(
    path: string,
    options: Omit<SandboxFileReadOptions, "format">,
    encoding: "utf8" | "base64"
  ): Promise<FileReadWireResponse> {
    return this.transport.requestJSON<FileReadWireResponse>("/sandbox/files/read", {
      method: "POST",
      body: this.withRunAsBody({
        path,
        offset: options.offset,
        length: options.length,
        encoding,
      }),
      headers: {
        "content-type": "application/json",
      },
    });
  }

  private async writeSingle(
    path: string,
    data: string,
    encoding: "utf8" | "base64",
    options: { append?: boolean; mode?: string }
  ): Promise<SandboxFileWriteInfo> {
    const response = await this.transport.requestJSON<FileWriteWireResponse>(
      "/sandbox/files/write",
      {
        method: "POST",
        body: this.withRunAsBody({
          path,
          data,
          encoding,
          append: options.append,
          mode: options.mode,
        }),
        headers: {
          "content-type": "application/json",
        },
      }
    );

    return normalizeWriteInfo(response.files[0]!);
  }

  private withRunAsQuery<T extends Record<string, string | number | boolean | undefined>>(
    params: T
  ): T & { runAs?: string } {
    if (!this.defaultRunAs) {
      return params;
    }
    return {
      ...params,
      runAs: this.defaultRunAs,
    };
  }

  private withRunAsBody<T extends object>(body: T): string {
    if (!this.defaultRunAs) {
      return JSON.stringify(body);
    }
    return JSON.stringify({
      ...body,
      runAs: this.defaultRunAs,
    });
  }
}
