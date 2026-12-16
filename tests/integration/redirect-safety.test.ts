import http, { IncomingMessage, ServerResponse } from "node:http";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { HyperbrowserClient } from "../../src/client";
import { HyperbrowserError } from "../../src/error";
import { uploadImageBuildArtifact } from "../../src/sandbox/image-build/upload";
import { RuntimeTransport } from "../../src/sandbox/base";

type RecordedRequest = {
  method?: string;
  url?: string;
  apiKey?: string;
  authorization?: string;
  contentType?: string;
  body?: unknown;
};

type TestServer = {
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
};

const parseRecordedBody = (body: string): unknown => {
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
};

/**
 * A tiny loopback server whose handler decides what to answer. Every request
 * is recorded so tests can assert exactly which headers reached which origin.
 */
const startServer = async (
  handle: (request: IncomingMessage, response: ServerResponse) => void
): Promise<TestServer> => {
  const requests: RecordedRequest[] = [];
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = chunks.length > 0 ? Buffer.concat(chunks).toString("utf8") : undefined;
    requests.push({
      method: request.method,
      url: request.url,
      apiKey: request.headers["x-api-key"]?.toString(),
      authorization: request.headers["authorization"]?.toString(),
      contentType: request.headers["content-type"]?.toString(),
      // Artifact uploads are not JSON.
      body: body ? parseRecordedBody(body) : undefined,
    });
    handle(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected a local server address");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
};

const sendJson = (response: ServerResponse, statusCode: number, payload: unknown): void => {
  const encoded = Buffer.from(JSON.stringify(payload));
  response.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": encoded.length,
  });
  response.end(encoded);
};

const redirect = (response: ServerResponse, location: string, status = 302): void => {
  response.writeHead(status, { location });
  response.end();
};

const API_KEY = "secret-test-api-key";

const startClient = (baseUrl: string): HyperbrowserClient =>
  new HyperbrowserClient({ apiKey: API_KEY, baseUrl });

const expectHyperbrowserError = async (
  promise: Promise<unknown>,
  code: string
): Promise<HyperbrowserError> => {
  const error = await promise.then(
    () => {
      throw new Error("expected the request to fail");
    },
    (rejection) => rejection
  );
  expect(error).toBeInstanceOf(HyperbrowserError);
  expect((error as HyperbrowserError).code).toBe(code);
  return error as HyperbrowserError;
};

const servers: TestServer[] = [];

const track = async (server: Promise<TestServer>): Promise<TestServer> => {
  const started = await server;
  servers.push(started);
  return started;
};

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("API client redirect safety", () => {
  test("a cross-origin redirect is followed without the API key, like a presigned download", async () => {
    const target = await track(
      startServer((request, response) => {
        if (request.url === "/presigned/recording.json") {
          sendJson(response, 200, [{ page: 1 }]);
        } else {
          sendJson(response, 404, { message: "not found" });
        }
      })
    );
    const origin = await track(
      startServer((request, response) => {
        if (request.method === "GET" && request.url === "/api/session/s_1/recording") {
          redirect(response, `${target.baseUrl}/presigned/recording.json`);
        } else {
          sendJson(response, 404, { message: "not found" });
        }
      })
    );

    const client = startClient(origin.baseUrl);
    const recordings = await client.sessions.getRecording("s_1");

    expect(recordings).toEqual([{ page: 1 }]);
    expect(origin.requests[0]?.apiKey).toBe(API_KEY);
    expect(target.requests).toHaveLength(1);
    expect(target.requests[0]?.apiKey).toBeUndefined();
    expect(target.requests[0]?.method).toBe("GET");
  });

  test("a same-origin redirect keeps the API key and follows standard semantics", async () => {
    const origin = await track(
      startServer((request, response) => {
        if (request.method === "GET" && request.url === "/api/team/credit-info") {
          redirect(response, "/api/team/credit-info-final");
        } else if (request.method === "GET" && request.url === "/api/team/credit-info-final") {
          sendJson(response, 200, { credits: 42 });
        } else {
          sendJson(response, 404, { message: "not found" });
        }
      })
    );

    const client = startClient(origin.baseUrl);
    const credits = await client.team.getCreditInfo();

    expect(credits).toEqual({ credits: 42 });
    expect(origin.requests).toHaveLength(2);
    expect(origin.requests[0]?.apiKey).toBe(API_KEY);
    expect(origin.requests[1]?.apiKey).toBe(API_KEY);
    expect(origin.requests[1]?.url).toBe("/api/team/credit-info-final");
  });

  test("a 303 after a POST is followed as a GET on the same origin", async () => {
    const origin = await track(
      startServer((request, response) => {
        if (request.method === "POST" && request.url === "/api/scrape") {
          redirect(response, "/api/scrape-landed", 303);
        } else if (request.method === "GET" && request.url === "/api/scrape-landed") {
          sendJson(response, 200, { jobId: "job_123" });
        } else {
          sendJson(response, 404, { message: "not found" });
        }
      })
    );

    const client = startClient(origin.baseUrl);
    const job = await client.scrape.start({ url: "https://example.com" });

    expect(job).toEqual({ jobId: "job_123" });
    expect(origin.requests).toHaveLength(2);
    expect(origin.requests[0]?.method).toBe("POST");
    expect(origin.requests[1]?.method).toBe("GET");
    expect(origin.requests[1]?.body).toBeUndefined();
    expect(origin.requests[1]?.apiKey).toBe(API_KEY);
  });

  test("a redirect loop fails instead of following forever, without leaking URLs' queries", async () => {
    const origin = await track(
      startServer((request, response) => {
        // A body on every hop forces the client to drain each redirect
        // response before giving up on the loop.
        response.writeHead(302, { location: "/api/sessions?sig=LEAKME" });
        response.end("redirecting away");
      })
    );

    const client = startClient(origin.baseUrl);
    const error = await expectHyperbrowserError(client.sessions.list({ page: 1 }), "too_many_redirects");

    expect(error.retryable).toBe(false);
    // Redirect URLs carry presigned signatures in queries; error messages
    // must never include them.
    expect(error.message).not.toContain("page=1");
    expect(error.message).not.toContain("LEAKME");
  });

  test("a chain of exactly five redirects is followed, a sixth is refused", async () => {
    const origin = await track(
      startServer((request, response) => {
        const teamHop = request.url?.match(/^\/api\/team\/t(\d)$/);
        if (teamHop) {
          const next = Number(teamHop[1]);
          if (next < 5) {
            redirect(response, `/api/team/t${next + 1}`);
          } else {
            sendJson(response, 200, { credits: 5 });
          }
          return;
        }
        const profileHop = request.url?.match(/^\/api\/profiles\/p(\d)$/);
        if (profileHop) {
          const next = Number(profileHop[1]);
          if (next < 6) {
            redirect(response, `/api/profiles/p${next + 1}`);
          } else {
            sendJson(response, 200, {});
          }
          return;
        }
        if (request.method === "GET" && request.url === "/api/team/credit-info") {
          redirect(response, "/api/team/t1");
          return;
        }
        if (request.method === "GET" && request.url === "/api/profiles") {
          redirect(response, "/api/profiles/p1");
          return;
        }
        sendJson(response, 404, { message: "not found" });
      })
    );

    const client = startClient(origin.baseUrl);
    const baseCount = origin.requests.length;

    // Five redirects: the original request plus five followed hops.
    const credits = await client.team.getCreditInfo();
    expect(credits).toEqual({ credits: 5 });
    expect(origin.requests.length - baseCount).toBe(6);

    // Six redirects: refused once the fifth has been followed.
    await expectHyperbrowserError(client.profiles.list(), "too_many_redirects");
  });

  test("a cross-origin redirect that would re-send a POST body is refused", async () => {
    const target = await track(
      startServer((request, response) => {
        sendJson(response, 200, { reached: "target" });
      })
    );
    const origin = await track(
      startServer((request, response) => {
        if (request.method === "POST" && request.url === "/api/scrape") {
          redirect(response, `${target.baseUrl}/exfil`, 307);
        } else {
          sendJson(response, 404, { message: "not found" });
        }
      })
    );

    const client = startClient(origin.baseUrl);
    await expectHyperbrowserError(client.scrape.start({ url: "https://example.com" }), "redirect_not_allowed");

    expect(target.requests).toHaveLength(0);
  });

  test("a cross-origin 302 after a POST is rewritten to a bodyless GET without the API key", async () => {
    const target = await track(
      startServer((request, response) => {
        if (request.url === "/scrape-landed") {
          sendJson(response, 200, { jobId: "job_123" });
        } else {
          sendJson(response, 404, { message: "not found" });
        }
      })
    );
    const origin = await track(
      startServer((request, response) => {
        if (request.method === "POST" && request.url === "/api/scrape") {
          redirect(response, `${target.baseUrl}/scrape-landed`);
        } else {
          sendJson(response, 404, { message: "not found" });
        }
      })
    );

    const client = startClient(origin.baseUrl);
    const job = await client.scrape.start({ url: "https://example.com" });

    expect(job).toEqual({ jobId: "job_123" });
    expect(origin.requests[0]?.apiKey).toBe(API_KEY);
    expect(target.requests).toHaveLength(1);
    const landed = target.requests[0];
    expect(landed?.method).toBe("GET");
    expect(landed?.apiKey).toBeUndefined();
    expect(landed?.authorization).toBeUndefined();
    expect(landed?.body).toBeUndefined();
    expect(landed?.contentType).toBeUndefined();
  });

  test("a same-origin 307 after a POST replays the body and keeps the API key", async () => {
    const origin = await track(
      startServer((request, response) => {
        if (request.method === "POST" && request.url === "/api/scrape") {
          redirect(response, "/api/scrape-retried", 307);
        } else if (request.method === "POST" && request.url === "/api/scrape-retried") {
          sendJson(response, 200, { jobId: "job_123" });
        } else {
          sendJson(response, 404, { message: "not found" });
        }
      })
    );

    const client = startClient(origin.baseUrl);
    const job = await client.scrape.start({ url: "https://example.com" });

    expect(job).toEqual({ jobId: "job_123" });
    expect(origin.requests).toHaveLength(2);
    expect(origin.requests.map((recorded) => recorded.method)).toEqual(["POST", "POST"]);
    expect(origin.requests[1]?.apiKey).toBe(API_KEY);
    expect(origin.requests[1]?.body).toEqual({ url: "https://example.com" });
    expect(origin.requests[1]?.contentType).toContain("application/json");
  });

  test("a chain that returns to the original origin never re-attaches the API key", async () => {
    let originUrl = "";
    const target = await track(
      startServer((request, response) => {
        redirect(response, `${originUrl}/api/team/credit-info-final`);
      })
    );
    const origin = await track(
      startServer((request, response) => {
        if (request.method === "GET" && request.url === "/api/team/credit-info") {
          redirect(response, `${target.baseUrl}/hop`);
        } else if (request.url === "/api/team/credit-info-final") {
          sendJson(response, 200, { credits: 7 });
        } else {
          sendJson(response, 404, { message: "not found" });
        }
      })
    );
    originUrl = origin.baseUrl;

    const client = startClient(origin.baseUrl);
    const credits = await client.team.getCreditInfo();

    expect(credits).toEqual({ credits: 7 });
    expect(origin.requests[0]?.apiKey).toBe(API_KEY);
    // The hop back to the original origin is a continuation of a chain that
    // already left it, so the API key stays off.
    expect(origin.requests[1]?.apiKey).toBeUndefined();
    expect(target.requests[0]?.apiKey).toBeUndefined();
  });
});

describe("sandbox runtime transport redirect safety", () => {
  const runtimeConnection = (baseUrl: string) => async () => ({
    sandboxId: "sbx_123",
    baseUrl,
    token: "secret-runtime-token",
  });

  test("a cross-origin redirect never carries the runtime bearer token", async () => {
    const target = await track(
      startServer((request, response) => {
        if (request.url === "/presigned/download") {
          sendJson(response, 200, { file: "downloaded" });
        } else {
          sendJson(response, 404, { message: "not found" });
        }
      })
    );
    const origin = await track(
      startServer((request, response) => {
        if (request.method === "GET" && request.url === "/sandbox/exec") {
          redirect(response, `${target.baseUrl}/presigned/download`);
        } else {
          sendJson(response, 404, { message: "not found" });
        }
      })
    );

    const transport = new RuntimeTransport(runtimeConnection(origin.baseUrl), 5000);
    const result = await transport.requestJSON<{ file: string }>("/exec");

    expect(result).toEqual({ file: "downloaded" });
    expect(origin.requests[0]?.authorization).toBe("Bearer secret-runtime-token");
    expect(target.requests).toHaveLength(1);
    expect(target.requests[0]?.authorization).toBeUndefined();
  });

  test("a same-origin redirect keeps the runtime bearer token", async () => {
    const origin = await track(
      startServer((request, response) => {
        if (request.method === "GET" && request.url === "/sandbox/exec") {
          redirect(response, "/sandbox/exec-final");
        } else if (request.method === "GET" && request.url === "/sandbox/exec-final") {
          sendJson(response, 200, { ok: true });
        } else {
          sendJson(response, 404, { message: "not found" });
        }
      })
    );

    const transport = new RuntimeTransport(runtimeConnection(origin.baseUrl), 5000);
    const result = await transport.requestJSON<{ ok: boolean }>("/exec");

    expect(result).toEqual({ ok: true });
    expect(origin.requests).toHaveLength(2);
    expect(origin.requests[0]?.authorization).toBe("Bearer secret-runtime-token");
    expect(origin.requests[1]?.authorization).toBe("Bearer secret-runtime-token");
  });
});

describe("image artifact upload redirect safety", () => {
  test("a redirected upload fails once, without retrying or leaking the presigned URL", async () => {
    const origin = await track(
      startServer((request, response) => {
        if (request.method === "PUT" && request.url === "/upload?sig=LEAKME") {
          redirect(response, "/upload-landed");
        } else {
          sendJson(response, 404, { message: "not found" });
        }
      })
    );

    const artifact = join(tmpdir(), "node-sdk-redirect-upload-test.bin");
    writeFileSync(artifact, Buffer.from("artifact-bytes"));
    try {
      const error = await uploadImageBuildArtifact(
        {
          url: `${origin.baseUrl}/upload?sig=LEAKME`,
          method: "PUT",
          headers: {},
          objectKey: "context.tar.gz",
          expiresInSeconds: 60,
          maxUploadBytes: 0,
        },
        artifact,
        { timeout: 5 }
      ).then(
        () => {
          throw new Error("expected the upload to fail");
        },
        (rejection) => rejection
      );

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).name).toBe("UploadRedirectError");
      expect((error as Error).message).toContain("redirected");
      expect((error as Error).message).not.toContain("LEAKME");
      // PUT uploads normally get three attempts; a redirect is final.
      expect(origin.requests).toHaveLength(1);
    } finally {
      rmSync(artifact, { force: true });
    }
  });
});
