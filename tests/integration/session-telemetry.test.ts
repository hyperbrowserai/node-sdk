import type { RequestListener, ServerResponse } from "http";
import { afterAll, beforeAll, describe, expect, expectTypeOf, test } from "vitest";
import { HyperbrowserClient, HyperbrowserError } from "../../src/client";
import { TELEMETRY_STREAM_TIMING } from "../../src/services/session-telemetry";
import type { SessionTelemetryEvent, SessionTelemetryStreamParams } from "../../src/types";
import { delay, localHTTP } from "../helpers/local-http";

const original = { ...TELEMETRY_STREAM_TIMING };
beforeAll(() => {
  Object.assign(TELEMETRY_STREAM_TIMING, { retryMinMs: 1, retryMaxMs: 5, idleMs: 200 });
});
afterAll(() => {
  Object.assign(TELEMETRY_STREAM_TIMING, original);
});

const event = (seq: number, text = "héllo") => ({
  seq,
  event: {
    type: "console_log",
    category: "console",
    timestamp: 1790000000000 + seq,
    sessionId: "session-1",
    pageId: null,
    targetId: null,
    truncated: false,
    data: { level: "log", text },
  },
});
const frame = (seq: number) => `id: ${seq}\ndata: ${JSON.stringify(event(seq))}\n\n`;

type Reply = (res: ServerResponse) => void | Promise<void>;
const sse =
  (body: string | Buffer[], then: (res: ServerResponse) => void = (res) => res.end()): Reply =>
  async (res) => {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    for (const chunk of Array.isArray(body) ? body : [body]) {
      res.write(chunk);
      await delay(5);
    }
    then(res);
  };
const drop = (res: ServerResponse) => void res.destroy();
const status =
  (code: number, body: unknown = { message: `status ${code}` }): Reply =>
  (res) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(code === 204 ? undefined : JSON.stringify(body));
  };

/** Answers the nth request with the nth reply, and records the requests. */
async function withReplies(
  replies: Reply[],
  run: (
    client: HyperbrowserClient,
    requests: string[],
    api: Awaited<ReturnType<typeof localHTTP>>
  ) => Promise<void>
) {
  const requests: string[] = [];
  const handler: RequestListener = async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push([req.method, decodeURIComponent(req.url!), body].filter(Boolean).join(" "));
    const reply = replies[requests.length - 1] ?? status(500, { message: "unexpected request" });
    await reply(res);
  };
  const api = await localHTTP(handler);
  try {
    await run(new HyperbrowserClient({ apiKey: "local-only", baseUrl: api.url }), requests, api);
  } finally {
    await api.close();
  }
}

const collect = async (client: HyperbrowserClient, params?: SessionTelemetryStreamParams) => {
  const received: number[] = [];
  for await (const { seq } of client.sessions.telemetry.stream("session-1", params))
    received.push(seq);
  return received;
};
const PATH = "GET /api/session/session-1/telemetry/stream";

describe("sessions.telemetry.stream", () => {
  test("resumes after every kind of drop without losing or repeating an event", async () => {
    const accented = Buffer.from(frame(10));
    const split = accented.indexOf(0xc3) + 1;
    await withReplies(
      [
        // Dropped before any event: resumes from where the stream started.
        sse("retry: 3000\nid: 7\n\n", drop),
        // Cut inside a frame: event 9 was not received.
        sse(`${frame(8)}id: 9\ndata: {"seq":9`, drop),
        drop,
        status(502),
        // Goes silent.
        sse(frame(9), () => {}),
        // Split inside a character; ends past events the filter left out.
        sse([
          Buffer.from(": ping\n\n"),
          accented.subarray(0, split),
          accented.subarray(split),
          Buffer.from("id: 14\n\n"),
        ]),
        status(204),
      ],
      async (client, requests) => {
        const received = [];
        for await (const envelope of client.sessions.telemetry.stream("session-1", {
          types: ["console_log", "console_error"],
        })) {
          received.push(envelope);
        }
        expect(received).toEqual([event(8), event(9), event(10)]);
        const query = `${PATH}?types=console_log&types=console_error`;
        expect(requests).toEqual([
          query,
          ...[7, 8, 8, 8, 9, 14].map((id) => `${query}&lastEventId=${id}`),
        ]);
      }
    );
  });

  test("a refusal and a failed first connection are thrown, not retried", async () => {
    await withReplies([sse(frame(1), drop), status(403)], async (client, requests) => {
      await expect(collect(client, { replay: "all" })).rejects.toMatchObject({ statusCode: 403 });
      expect(requests).toEqual([`${PATH}?replay=all`, `${PATH}?lastEventId=1`]);
    });
    await withReplies([status(502)], async (client, requests) => {
      await expect(collect(client)).rejects.toMatchObject({ statusCode: 502 });
      expect(requests).toHaveLength(1);
    });
  });

  test("an event that can't be parsed is thrown, not retried", async () => {
    await withReplies([sse("id: 43\ndata: {\n\n")], async (client, requests) => {
      await expect(collect(client, { lastEventId: 42 })).rejects.toBeInstanceOf(HyperbrowserError);
      expect(requests).toHaveLength(1);
    });
  });

  test("gives up after ten failures in a row", async () => {
    await withReplies(
      [sse(frame(1), drop), ...Array(10).fill(status(503))],
      async (client, requests) => {
        await expect(collect(client)).rejects.toMatchObject({ statusCode: 503 });
        expect(requests).toHaveLength(11);
      }
    );
  });

  test("a connection dropped at once is resumed, and starts the count over", async () => {
    await withReplies(
      [sse(": ping\n\n", drop), sse(frame(43)), status(204)],
      async (client, requests) => {
        await expect(collect(client, { lastEventId: 42 })).resolves.toEqual([43]);
        expect(requests).toEqual([42, 42, 43].map((id) => `${PATH}?lastEventId=${id}`));
      }
    );
    // There is no position to resume from yet.
    await withReplies([sse(": ping\n\n")], async (client, requests) => {
      await expect(collect(client)).rejects.toThrow("before it started");
      expect(requests).toHaveLength(1);
    });
    const failures = Array(9).fill(status(503));
    const replies = [
      sse(frame(1), drop),
      ...failures,
      sse(": ping\n\n", drop),
      ...failures,
      status(204),
    ];
    await withReplies(replies, async (client) => {
      await expect(collect(client)).resolves.toEqual([1]);
    });
  });

  test("the wait doubles when connections are dropped at once", async () => {
    Object.assign(TELEMETRY_STREAM_TIMING, { retryMinMs: 20, retryMaxMs: 1000 });
    const timed = async (reply: Reply) => {
      const started = Date.now();
      await withReplies([...Array(5).fill(reply), status(204)], async (client) => {
        await collect(client, { lastEventId: 42 });
      });
      return Date.now() - started;
    };
    try {
      // 20 + 40 + 80 + 160 + 320 ms
      expect(await timed(sse(frame(43), drop))).toBeGreaterThanOrEqual(610);
      // 5 * (50 + 20) ms
      const lasting = sse("id: 42\n\n", (res) => setTimeout(() => drop(res), 50));
      expect(await timed(lasting)).toBeLessThan(600);
    } finally {
      Object.assign(TELEMETRY_STREAM_TIMING, { retryMinMs: 1, retryMaxMs: 5 });
    }
  });

  test("reconnect: false reports a drop and returns at a clean end", async () => {
    await withReplies([sse(frame(1), drop), sse(frame(2))], async (client, requests) => {
      await expect(collect(client, { reconnect: false })).rejects.toBeInstanceOf(HyperbrowserError);
      await expect(collect(client, { reconnect: false, lastEventId: 1 })).resolves.toEqual([2]);
      expect(requests).toHaveLength(2);
    });
  });

  test("leaving the loop and aborting both close the connection", async () => {
    const open = sse(frame(1) + frame(2), () => {});
    await withReplies([open, open], async (client, _requests, api) => {
      for await (const { seq } of client.sessions.telemetry.stream("session-1")) {
        expect(seq).toBe(1);
        break;
      }
      await expect.poll(() => api.sockets.size).toBe(0);

      const controller = new AbortController();
      const received: number[] = [];
      const reading = (async () => {
        for await (const { seq } of client.sessions.telemetry.stream("session-1", {
          signal: controller.signal,
        })) {
          received.push(seq);
          if (seq === 2) setTimeout(() => controller.abort(), 10);
        }
      })();
      await expect(reading).rejects.toMatchObject({ code: "request_aborted" });
      expect(received).toEqual([1, 2]);
      await expect.poll(() => api.sockets.size).toBe(0);
    });
  });

  test("a caller slower than the idle timeout keeps its connection", async () => {
    await withReplies([sse(frame(1) + frame(2)), status(204)], async (client, requests) => {
      const received: number[] = [];
      for await (const { seq } of client.sessions.telemetry.stream("session-1")) {
        received.push(seq);
        await delay(300);
      }
      expect(received).toEqual([1, 2]);
      expect(requests).toHaveLength(2);
    });
  });
});

test("reads recent events, console logs and network calls", async () => {
  const page = {
    events: [event(3)],
    nextSeq: 3,
    hasMore: false,
    oldestSeq: 1,
    bufferExpired: false,
  };
  const pages = [{ id: "page-1", url: "https://example.com", timestamp: "1790000000000" }];
  await withReplies(
    [
      status(200, page),
      status(200, { consoleLogs: [{ log: "hi", timestamp: "1790000000001" }], pages }),
      status(200, {
        networkCalls: [{ url: "https://example.com", timestamp: 1790000000002 }],
        pages,
      }),
    ],
    async (client, requests) => {
      await expect(
        client.sessions.telemetry.list("session-1", {
          afterSeq: 2,
          categories: ["console"],
          order: "asc",
          limit: 5,
        })
      ).resolves.toEqual(page);
      const logs = await client.sessions.consoleLogs.list("session-1", {
        logLevels: ["error", "warning"],
      });
      expect([logs.consoleLogs[0].timestamp, logs.pages[0].timestamp]).toEqual([
        1790000000001, 1790000000000,
      ]);
      const calls = await client.sessions.networkCalls.list("session-1", {
        statusCodes: ["5xx"],
        limit: 10,
      });
      expect(calls.networkCalls[0].timestamp).toBe(1790000000002);
      expect(requests).toEqual([
        "GET /api/session/session-1/telemetry/events?afterSeq=2&categories=console&order=asc&limit=5",
        "GET /api/session/session-1/console?logLevels=error&logLevels=warning",
        "GET /api/session/session-1/network?statusCodes=5xx&limit=10",
      ]);
    }
  );
});

test("manages the team's OTLP destination and sends the session options", async () => {
  const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const params = {
    endpoint: "https://otel.example.com",
    signals: ["traces" as const],
    headers: { "x-api-key": "k" },
  };
  const refused = {
    success: false,
    results: [{ signal: "traces", success: false, statusCode: 401, error: "refused" }],
  };
  await withReplies(
    [
      status(200, { destination: null }),
      status(200, { destination: params }),
      status(200, refused),
      status(200, { deleted: true }),
      status(200, { id: "s" }),
    ],
    async (client, requests) => {
      const { destination } = client.telemetry;
      await expect(destination.get()).resolves.toEqual({ destination: null });
      await destination.set(params);
      await expect(destination.test()).resolves.toEqual(refused);
      await destination.delete();
      const options = {
        telemetryStream: true,
        otlpExport: { enabled: false },
        traceContext: { traceparent },
      };
      await client.sessions.create(options);
      expect(requests).toEqual([
        "GET /api/telemetry/destination",
        `PUT /api/telemetry/destination ${JSON.stringify(params)}`,
        "POST /api/telemetry/destination/test",
        "DELETE /api/telemetry/destination",
        `POST /api/session ${JSON.stringify(options)}`,
      ]);
    }
  );
});

test("checking an event's type narrows its data", () => {
  const read = (telemetry: SessionTelemetryEvent) => {
    if (telemetry.type === "console_error")
      expectTypeOf(telemetry.data.text).toEqualTypeOf<string>();
    if (telemetry.type === "network_response")
      expectTypeOf(telemetry.data.statusCode).toEqualTypeOf<number>();
  };
  expectTypeOf(read).toBeFunction();
});
