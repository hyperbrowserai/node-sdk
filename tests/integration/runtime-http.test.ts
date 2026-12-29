import type { ServerResponse } from "http";
import { createServer, type AddressInfo, type Socket } from "net";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { HyperbrowserError } from "../../src/error";
import { RuntimeTransport } from "../../src/sandbox/base";
import { SandboxProcessesApi } from "../../src/sandbox/process";
import { STREAM_RESUME, StreamResume } from "../../src/sandbox/process-output";
import { SandboxFilesApi } from "../../src/sandbox/files";
import { BaseService } from "../../src/services/base";
import { delay, localHTTP } from "../helpers/local-http";

const started =
  'event: started\ndata: {"id":"p","status":"running","command":"sleep 300","cwd":"/tmp","started_at":1}\n\n';
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function setup(handler: Parameters<typeof localHTTP>[0], timeout = 1000) {
  const server = await localHTTP(handler);
  cleanup.push(server.close);
  let refreshes = 0;
  const connection = { sandboxId: "s", token: "local", baseUrl: server.url };
  const transport = new RuntimeTransport(async (refresh) => {
    if (refresh) refreshes++;
    return connection;
  }, timeout);
  return {
    ...server,
    transport,
    files: new SandboxFilesApi(transport, async () => connection),
    processes: new SandboxProcessesApi(transport),
    refreshes: () => refreshes,
  };
}
describe("runtime HTTP lifetime", () => {
  test("CR-only events are delivered before the response ends", async () => {
    const api = await setup((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(started.replace(/\n/g, "\r"));
    });
    const stream = await api.transport.openSSE("/stream", undefined, { idleTimeoutMs: 100 });
    try {
      expect((await stream.events.next()).value?.event).toBe("started");
    } finally {
      stream.close();
    }
  });
  test("disconnect releases the actual process socket", async () => {
    let closed = false;
    const api = await setup((_req, res) => {
      res.on("close", () => (closed = true));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(started);
    });
    const handle = await api.processes.start("sleep 300");
    handle.disconnect();
    await expect(handle.wait()).rejects.toMatchObject({ code: "incomplete_output" });
    await delay(25);
    expect(closed).toBe(true);
    expect(api.sockets.size).toBe(0);
  });
  test("idle timeout rejects instead of completing and releases its socket", async () => {
    const api = await setup((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(started);
    });
    const stream = await api.transport.openSSE("/processes", undefined, {
      method: "POST",
      idleTimeoutMs: 20,
    });
    expect((await stream.events.next()).value?.event).toBe("started");
    await expect(stream.events.next()).rejects.toMatchObject({
      code: "stream_idle_timeout",
      method: "POST",
      path: "/processes",
      statusCode: 200,
    });
    await delay(20);
    expect(api.sockets.size).toBe(0);
  });
  test("heartbeats reset the idle budget and split UTF-8 is preserved", async () => {
    const api = await setup((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const data = Buffer.from('event: output\ndata: {"data":"€"}\n\n');
      const split = data.indexOf(Buffer.from("€")) + 1;
      res.write(data.subarray(0, split));
      setTimeout(() => res.write(data.subarray(split)), 10);
      const timer = setInterval(() => res.write(": ping\n\n"), 10);
      setTimeout(() => {
        clearInterval(timer);
        res.end();
      }, 70);
      res.once("close", () => clearInterval(timer));
    });
    const stream = await api.transport.openSSE("/stream", undefined, { idleTimeoutMs: 35 });
    const events = [];
    for await (const event of stream.events) events.push(event);
    expect(events).toHaveLength(1);
    expect(events[0].data).toEqual({ data: "€" });
  });
  test("AbortSignal cancels collection without another process POST", async () => {
    let starts = 0;
    const api = await setup((_req, res) => {
      starts++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(started);
    });
    const controller = new AbortController();
    const handle = await api.processes.start("sleep 300", { signal: controller.signal });
    controller.abort();
    await expect(handle.wait()).rejects.toMatchObject({
      code: "request_aborted",
      retryable: false,
    });
    await delay(20);
    expect(starts).toBe(1);
    expect(api.sockets.size).toBe(0);
  });
  test("JSON-only receivers are rejected without a repeated command or socket leak", async () => {
    let starts = 0;
    const api = await setup((_req, res) => {
      starts++;
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"process":');
    });
    await expect(api.processes.start("echo hi")).rejects.toMatchObject({
      code: "streaming_not_supported",
    });
    await delay(20);
    expect(starts).toBe(1);
    expect(api.sockets.size).toBe(0);
  });
  test("normal response body reads have a deadline after headers", async () => {
    const api = await setup((_req, res) => {
      res.writeHead(200);
      res.write('{"partial":');
    }, 25);
    await expect(api.transport.requestJSON("/files/read")).rejects.toMatchObject({
      service: "runtime",
      retryable: true,
    });
  });
  test("empty successful chunked responses return an empty object", async () => {
    const api = await setup((_req, res) => {
      res.writeHead(200, { "transfer-encoding": "chunked" });
      res.end();
    });
    expect(await api.transport.requestJSON("/files/delete", { method: "POST" })).toEqual({});
  });
  test("401 refresh closes the replaced response before retrying", async () => {
    let count = 0;
    let firstClosed = false;
    const api = await setup((_req, res) => {
      count++;
      if (count === 1) {
        res.on("close", () => (firstClosed = true));
        res.writeHead(401);
        res.write("expired");
      } else res.end('{"ok":true}');
    });
    expect(await api.transport.requestJSON("/stat")).toEqual({ ok: true });
    await delay(20);
    expect(firstClosed).toBe(true);
    expect(api.refreshes()).toBe(1);
  });
});

test("control body failures retain response context and caller cancellation", async () => {
  const api = await setup((_req, res) => {
    res.writeHead(200, { "x-request-id": "partial-response" });
    res.write("{");
  });
  class Service extends BaseService {
    read(signal: AbortSignal) {
      return this.request("/body?private=value", { signal });
    }
  }
  const controller = new AbortController();
  const pending = new Service("local", api.url, 1000).read(controller.signal);
  const rejected = expect(pending).rejects.toMatchObject({
    code: "request_aborted",
    statusCode: 200,
    requestId: "partial-response",
    method: "GET",
    path: "/body",
    retryable: false,
    service: "control",
  });
  await delay(25);
  controller.abort();
  await rejected;
});

test("runtime HTTP errors include method and query-free path context", async () => {
  const api = await setup((_req, res) => {
    res.writeHead(409, { "x-request-id": "conflict" });
    res.end(JSON.stringify({ code: "conflict", message: "Cannot move" }));
  });
  await expect(
    api.transport.requestJSON("/files/move?private=value", { method: "POST", body: "{}" })
  ).rejects.toMatchObject({
    statusCode: 409,
    requestId: "conflict",
    method: "POST",
    path: "/files/move",
  });
});
describe("true file streaming", () => {
  test("downloads expose chunks before EOF and break releases the connection", async () => {
    let closed = false;
    let url = "";
    const api = await setup((req, res) => {
      url = req.url!;
      res.on("close", () => (closed = true));
      res.write(Buffer.alloc(128 * 1024, 7));
    });
    for await (const chunk of api.files.withRunAs("root").downloadStream("/large")) {
      expect(chunk[0]).toBe(7);
      break;
    }
    await delay(20);
    expect(closed).toBe(true);
    expect(url).toContain("runAs=root");
  });
  test("uploads are pull-based and preserve content length and runAs", async () => {
    let firstRead!: () => void;
    const first = new Promise<void>((resolve) => (firstRead = resolve));
    let bytes = 0;
    let url = "";
    let length = "";
    const api = await setup((req, res) => {
      url = req.url!;
      length = req.headers["content-length"]!;
      req.on("data", (chunk) => {
        bytes += chunk.length;
        firstRead();
      });
      req.on("end", () => res.end(JSON.stringify({ path: "/large", bytesWritten: bytes })));
    });
    const size = 20 * 1024 * 1024;
    async function* source() {
      yield Buffer.alloc(65536);
      await first;
      for (let i = 65536; i < size; i += 65536) yield Buffer.alloc(65536);
    }
    expect(
      await api.files.withRunAs("root").uploadStream("/large", source(), { contentLength: size })
    ).toEqual({ path: "/large", bytesWritten: size });
    expect(length).toBe(String(size));
    expect(url).toContain("runAs=root");
  });
  test("a streamed upload receiving 401 is never replayed", async () => {
    let requests = 0;
    let released = false;
    const api = await setup((req, res) => {
      requests++;
      req.once("data", () => {
        res.writeHead(401);
        res.end("expired");
      });
    });
    async function* source() {
      try {
        for (let i = 0; i < 100; i++) {
          yield Buffer.alloc(65536);
          await delay(2);
        }
      } finally {
        released = true;
      }
    }
    await expect(api.files.uploadStream("/large", source())).rejects.toMatchObject({
      code: "stream_not_replayable",
    });
    await delay(25);
    expect(requests).toBe(1);
    expect(api.refreshes()).toBe(0);
    expect(released).toBe(true);
  });
});

test("file aliases preserve operation payloads and overwrite false", async () => {
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  const file = {
    path: "/b",
    name: "b",
    type: "file",
    size: 0,
    mode: 0,
    permissions: "",
    owner: "root",
    group: "root",
  };
  const api = await setup(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method!, url: req.url!, body: body ? JSON.parse(body) : undefined });
    res.end(JSON.stringify({ file, entry: file, created: true }));
  });
  const files = api.files.withRunAs("root");
  expect(await files.stat("/b")).toMatchObject({ name: "b" });
  expect(await files.mkdir("/b", { parents: true })).toBe(true);
  await files.rename("/a", "/b", { overwrite: false });
  await files.move({ source: "/b", destination: "/c", overwrite: true });
  await files.delete("/c", { recursive: true });
  expect(calls[0].url).toContain("runAs=root");
  expect(calls.slice(1).map((call) => call.body)).toEqual([
    { path: "/b", parents: true, runAs: "root" },
    { from: "/a", to: "/b", overwrite: false, runAs: "root" },
    { from: "/b", to: "/c", overwrite: true, runAs: "root" },
    { path: "/c", recursive: true, runAs: "root" },
  ]);
});

test.each([false, true])("heartbeats outlive ordinary request deadlines (refresh=%s)", async (refresh) => {
  let calls = 0;
  const api = await setup((_req, res) => {
    calls++;
    if (refresh && calls === 1) { res.writeHead(401); res.end("expired"); return; }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(started);
    const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 15);
    const finish = setTimeout(() => res.end('event: done\ndata: {"last_seq":0}\n\n'), 150);
    res.once("close", () => { clearInterval(heartbeat); clearTimeout(finish); });
  }, 50);
  const stream = await api.transport.openSSE("/processes", undefined, { method: "POST", idleTimeoutMs: 100 });
  const events = [];
  for await (const event of stream.events) events.push(event.event);
  expect(events).toEqual(["started", "done"]);
  expect(calls).toBe(refresh ? 2 : 1);
  expect(api.refreshes()).toBe(refresh ? 1 : 0);
});
test("SSE response headers retain the ordinary deadline without replaying POST", async () => {
  let requests = 0;
  const api = await setup(() => { requests++; }, 30);
  await expect(api.transport.openSSE("/processes", undefined, { method: "POST" })).rejects.toMatchObject({ service: "runtime", method: "POST", retryable: true });
  await delay(15);
  expect(requests).toBe(1);
  expect(api.sockets.size).toBe(0);
});
test("canceling an upload releases its producer and socket without replay", async () => {
  const controller = new AbortController();
  let requests = 0; let released = false;
  const api = await setup((req) => { requests++; req.once("data", () => controller.abort()); });
  async function* chunks() {
    try { for (let i = 0; i < 1000; i++) { yield Buffer.alloc(32768); await delay(5); } }
    finally { released = true; }
  }
  await expect(api.files.uploadStream("/file", chunks(), { signal: controller.signal })).rejects.toMatchObject({ code: "request_aborted", retryable: false });
  await expect.poll(() => released, { timeout: 1000 }).toBe(true);
  await expect.poll(() => api.sockets.size, { timeout: 1000 }).toBe(0);
  expect(requests).toBe(1);
});

describe("resuming a broken command stream", () => {
  const defaults = { ...STREAM_RESUME };
  beforeEach(() => void (STREAM_RESUME.firstDelayMs = 5));
  afterEach(() => void Object.assign(STREAM_RESUME, defaults));

  const send = (res: ServerResponse, event: string, data: unknown) =>
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const open = (res: ServerResponse) =>
    res.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (seq: number, data: Buffer, encoded = true) => ({
    seq,
    stream: "stdout",
    timestamp: seq,
    ...(encoded
      ? { data: data.toString("base64"), encoding: "base64" }
      : { data: data.toString("utf8") }), // What older sandboxes replay.
  });
  const done = (seq: number) => ({
    id: "p", status: "exited", exit_code: 0, started_at: 1, completed_at: 2, last_seq: seq,
  });

  test.each([
    ["dropped", ""],
    ["cut in an event", 'event: output\ndata: {"seq": 2, "str'],
    ["cut after a line", "event: output\n"],
  ])("continues after the last output, across errors and repeated breaks (%s)", async (_, partial) => {
    // The second chunk ends a euro sign that the first one starts.
    const chunks = [Buffer.from([0x61, 0xe2]), Buffer.from([0x82, 0xac, 0x62]), Buffer.from("c")];
    const statuses = [503, 502];
    const requests: string[] = [];
    const api = await setup((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      if (req.method === "POST") {
        open(res);
        res.write(started);
        send(res, "output", chunk(1, chunks[0]));
        if (partial) res.end(partial); // A clean end in the middle of the next event.
        else setTimeout(() => res.destroy(), 20);
        return;
      }
      const status = statuses.shift();
      if (status) {
        res.writeHead(status, { "content-type": "application/json" });
        res.end('{"error":"sandbox handoff timed out"}');
        return;
      }
      const seq = Number(new URL(req.url!, "http://x").searchParams.get("from_seq"));
      open(res);
      send(res, "output", chunk(seq, chunks[seq - 1]));
      if (seq === 3) send(res, "done", done(3));
      res.end();
    });
    const handle = await api.processes.start("sleep 300");
    expect(await handle.wait({ timeoutSec: 5 })).toMatchObject({ stdout: "a€bc", exitCode: 0 });
    const replay = (seq: number) => `GET /sandbox/processes/p/stream?from_seq=${seq}&encoding=base64`;
    expect(requests).toEqual([
      "POST /sandbox/processes", replay(2), replay(2), replay(2), replay(3),
    ]);
  });

  test.each([
    [410, { error: "gone", code: "replay_window_expired" }, /no longer has/],
    [410, { error: "sandbox session ended" }, /session ended/],
    [404, { error: "session not found", code: "not_found" }, /not found/],
  ])("a permanent %s ends it", async (status, body, reason) => {
    let requests = 0;
    const api = await setup((req, res) => {
      requests++;
      if (req.method === "POST") {
        open(res);
        res.end(started);
        return;
      }
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
    const handle = await api.processes.start("sleep 300");
    const error = await handle.wait({ timeoutSec: 5 }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "incomplete_output", retryable: false, cause: { statusCode: status } });
    expect((error as Error).message).toMatch(reason);
    expect(requests).toBe(2);
  });

  test("a text replay never returns a damaged character", async () => {
    const api = await setup((req, res) => {
      open(res);
      if (req.method === "POST") {
        res.write(started);
        send(res, "output", chunk(1, Buffer.from([0xe2])));
      } else {
        send(res, "output", chunk(2, Buffer.from([0x82, 0xac]), false));
        send(res, "done", done(2));
      }
      res.end();
    });
    const handle = await api.processes.start("sleep 300");
    await expect(handle.wait({ timeoutSec: 5 })).rejects.toThrow(/resumed exactly/);
  });

  // Real errors, as they reach the collector. A null delay means not to try again.
  test("resumes after every kind of broken connection", async () => {
    let answer: (socket: Socket) => void = () => {};
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.once("data", () => answer(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "::1", resolve));
    const url = `http://[::1]:${(server.address() as AddressInfo).port}`;
    const read = async (baseUrl: string, idleTimeoutMs?: number) => {
      const connection = { sandboxId: "s", token: "local", baseUrl };
      const transport = new RuntimeTransport(async () => connection, 200);
      try {
        const stream = await transport.openSSE("/stream", undefined, { idleTimeoutMs });
        for await (const _ of stream.events);
      } catch (error) {
        return error;
      }
      return new Error("nothing broke");
    };
    const head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n";
    const errors: Record<string, unknown> = {};
    answer = (socket) => socket.destroy();
    errors["closed before the headers"] = await read(url);
    answer = () => {};
    errors["no headers"] = await read(url);
    answer = (socket) => socket.end(head + "3\r\n: x\r\n");
    errors["closed in the body"] = await read(url);
    answer = (socket) => {
      socket.write(head + "3\r\n: x\r\n");
      setTimeout(() => socket.resetAndDestroy(), 20);
    };
    errors["reset in the body"] = await read(url);
    answer = (socket) => socket.write(head + "not a chunk\r\n");
    errors["invalid chunk"] = await read(url);
    answer = (socket) => socket.write(head);
    errors["silent"] = await read(url, 50);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      answer = () => {};
    });
    errors["refused"] = await read(url);
    for (const [name, error] of Object.entries(errors))
      expect(new StreamResume().delay(error), `${name}: ${error}`).not.toBeNull();
  });

  test.each([
    ["a bug in the SDK", new TypeError("x is not a function")],
    [
      "a malformed control answer",
      new HyperbrowserError("Failed to parse JSON response", {
        statusCode: 200,
        service: "control",
        cause: new SyntaxError("Unexpected token"),
      }),
    ],
    ["a refused control answer", new HyperbrowserError("no runtime", { service: "control" })],
  ])("does not try again after %s", async (_, error) => {
    let refresh = false;
    const server = await localHTTP((_req, res) => {
      refresh = true;
      open(res);
      res.end(started);
    });
    cleanup.push(server.close);
    const connection = { sandboxId: "s", token: "local", baseUrl: server.url };
    let asked = 0;
    const transport = new RuntimeTransport(async () => {
      if (!refresh) return connection;
      asked++;
      throw error;
    }, 1000);
    const handle = await new SandboxProcessesApi(transport).start("sleep 300");
    await expect(handle.wait({ timeoutSec: 5 })).rejects.toMatchObject({
      code: "incomplete_output",
      cause: error,
    });
    expect(asked).toBe(1);
  });

  test("gives up when the window is over", async () => {
    STREAM_RESUME.windowMs = 100;
    let posts = 0;
    let gets = 0;
    const api = await setup((req, res) => {
      if (req.method !== "POST") gets++;
      else {
        posts++;
        open(res);
        res.end(started);
        return;
      }
      res.writeHead(503, { "content-type": "application/json" });
      res.end('{"error":"sandbox handoff timed out"}');
    });
    const handle = await api.processes.start("sleep 300");
    await expect(handle.wait({ timeoutSec: 5 })).rejects.toThrow(/handoff timed out/);
    expect(posts).toBe(1);
    expect(gets).toBeGreaterThan(2);
  });

  const shortWindow = () =>
    Object.assign(STREAM_RESUME, { maxDelayMs: 30, windowMs: 600, healthyMs: 250 });

  test("gives a quiet stream that worked a new window", async () => {
    shortWindow();
    let gets = 0;
    const api = await setup(async (req, res) => {
      open(res);
      if (req.method === "POST") return void res.end(started);
      if (++gets > 4) send(res, "done", done(0)); // Well after the first window.
      else {
        // The time counts from the headers, as the first ping can take long.
        res.flushHeaders();
        await delay(400);
        res.write(": ping\n\n");
      }
      res.end();
    });
    const handle = await api.processes.start("sleep 300");
    expect((await handle.wait({ timeoutSec: 5 })).exitCode).toBe(0);
    expect(gets).toBe(5);
  });

  test("gives a new window after output", async () => {
    shortWindow();
    STREAM_RESUME.healthyMs = 60_000;
    const api = await setup(async (req, res) => {
      open(res);
      if (req.method === "POST") return void res.end(started);
      const seq = Number(new URL(req.url!, "http://x").searchParams.get("from_seq"));
      await delay(200);
      send(res, "output", chunk(seq, Buffer.from("x")));
      if (seq === 6) send(res, "done", done(6));
      res.end();
    });
    const handle = await api.processes.start("sleep 300");
    expect((await handle.wait({ timeoutSec: 5 })).stdout).toBe("xxxxxx");
  });

  test.each([
    ["nothing", ""],
    ["a ping", ": ping\n\n"],
    ["a keepalive", "event: keepalive\ndata: {}\n\n"],
  ])("gives up on streams that only deliver %s", async (_, sent) => {
    shortWindow();
    let gets = 0;
    const api = await setup((req, res) => {
      open(res);
      if (req.method !== "POST") gets++;
      res.end(req.method === "POST" ? started : sent);
    });
    const handle = await api.processes.start("sleep 300");
    await expect(handle.wait({ timeoutSec: 5 })).rejects.toMatchObject({
      code: "incomplete_output",
    });
    expect(gets).toBeGreaterThan(2);
  });

  test.each(["disconnect", "abort"])("%s ends a request without headers", async (ending) => {
    let arrived = () => {};
    let ended = () => {};
    const waiting = new Promise<void>((resolve) => (arrived = resolve));
    const closed = new Promise<void>((resolve) => (ended = resolve));
    const api = await setup((req, res) => {
      if (req.method === "POST") {
        open(res);
        return void res.end(started);
      }
      res.once("close", ended);
      arrived(); // And never answer.
    }, 30_000);
    const controller = new AbortController();
    const handle = await api.processes.start("sleep 300", { signal: controller.signal });
    await waiting;
    if (ending === "disconnect") handle.disconnect();
    else controller.abort();
    await Promise.race([
      closed,
      delay(2000).then(() => Promise.reject(new Error("the request is still open"))),
    ]);
    await expect(handle.wait({ timeoutSec: 5 })).rejects.toMatchObject({
      code: ending === "disconnect" ? "incomplete_output" : "request_aborted",
    });
  });

  test("keeps the program alive between attempts only for a caller that waits", async () => {
    STREAM_RESUME.firstDelayMs = STREAM_RESUME.maxDelayMs = 60_000;
    const timers = () => process.getActiveResourcesInfo().filter((x) => x === "Timeout").length;
    const api = await setup((_req, res) => {
      open(res);
      res.end(started);
    });
    const handle = await api.processes.start("sleep 300");
    await delay(100);
    const before = timers();
    await expect(handle.wait({ timeoutMs: 20 })).rejects.toMatchObject({ code: "wait_timeout" });
    expect(timers()).toBe(before);
    const result = handle.wait().catch((error: unknown) => error);
    expect(timers()).toBe(before + 1);
    handle.disconnect();
    expect(await result).toMatchObject({ code: "incomplete_output" });
    expect(timers()).toBe(before);
  });

  test("keeps the program alive for a caller that waited before the break", async () => {
    STREAM_RESUME.firstDelayMs = STREAM_RESUME.maxDelayMs = 60_000;
    const timers = () => process.getActiveResourcesInfo().filter((x) => x === "Timeout").length;
    let end = () => {};
    const api = await setup((_req, res) => {
      open(res);
      res.write(started);
      end = () => void res.end();
    });
    const handle = await api.processes.start("sleep 300");
    const result = handle.wait().catch((error: unknown) => error);
    end();
    await delay(100);
    const paused = timers();
    handle.disconnect();
    await result;
    expect(timers()).toBe(paused - 1);
  });

  test.each(["clean", "broken"])("a %s end before the start event is not retryable", async (end) => {
    let requests = 0;
    const api = await setup((_req, res) => {
      requests++;
      open(res);
      res.write('event: started\ndata: {"id":"p"}\n');
      if (end === "clean") res.end();
      else setTimeout(() => res.destroy(), 20);
    });
    await expect(api.processes.start("sleep 300")).rejects.toMatchObject({
      code: "incomplete_output",
      retryable: false,
      message: expect.stringContaining("may have started"),
    });
    expect(requests).toBe(1);
  });

  test.each(["disconnect", "abort"])("%s ends the wait between attempts", async (ending) => {
    STREAM_RESUME.firstDelayMs = STREAM_RESUME.maxDelayMs = 60_000;
    let requests = 0;
    const api = await setup((_req, res) => {
      requests++;
      open(res);
      res.end(started);
    });
    const controller = new AbortController();
    const handle = await api.processes.start("sleep 300", { signal: controller.signal });
    await delay(50);
    if (ending === "disconnect") handle.disconnect();
    else controller.abort();
    await expect(handle.wait({ timeoutSec: 5 })).rejects.toMatchObject({
      code: ending === "disconnect" ? "incomplete_output" : "request_aborted",
    });
    expect(requests).toBe(1);
  });
});
