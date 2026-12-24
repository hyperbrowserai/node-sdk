import { describe, expect, test } from "vitest";
import { z } from "zod";
import { z as z3 } from "zod/v3";
import { HyperbrowserClient } from "../../src/client";
import { ComputerAction } from "../../src/types";
import { localHTTP } from "../helpers/local-http";

async function withApi(
  respond: (method: string, url: string, body: unknown, headers: Record<string, unknown>) => [number, unknown],
  run: (client: HyperbrowserClient, baseUrl: string) => Promise<void>,
) {
  const api = await localHTTP(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const [status, data] = respond(req.method!, req.url!, raw ? JSON.parse(raw) : undefined, req.headers);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(data === undefined ? undefined : JSON.stringify(data));
  });
  try {
    await run(new HyperbrowserClient({ apiKey: "local-only", baseUrl: api.url }), api.url);
  } finally {
    await api.close();
  }
}

describe("Python SDK wire parity", () => {
  test("extension listing preserves pagination and wraps legacy arrays as a single page", async () => {
    const extension = {
      id: "ext-1",
      name: "Test extension",
      createdAt: "2026-03-12",
      updatedAt: "2026-03-12",
    };
    const page = { extensions: [extension], totalCount: 17, page: 1, perPage: 10 };
    const empty = { extensions: [], totalCount: 0, page: 1, perPage: 10 };
    const replies = [page, [extension], empty, {}, null];
    await withApi(() => [200, replies.shift()], async (client) => {
      const result = await client.extensions.list();
      expect(result).toEqual(page);
      expect(result.extensions[0].id).toBe(extension.id);
      expect(result.totalCount).toBeGreaterThan(result.perPage);
      await expect(client.extensions.list()).resolves.toEqual({
        extensions: [extension], totalCount: 1, page: 1, perPage: 1,
      });
      await expect(client.extensions.list()).resolves.toEqual(empty);
      await expect(client.extensions.list()).rejects.toThrow(/Expected an extensions array/);
      await expect(client.extensions.list()).rejects.toThrow(/Expected an extensions array/);
    });
  });

  test("secret creation accepts browser metadata or the allowedOrigins shorthand", async () => {
    const received: unknown[] = [];
    const browser = { allowedOrigins: ["https://example.test"] };
    const metadata = Object.freeze({ browser });
    await withApi((_method, _url, body) => {
      received.push(body);
      return [200, { id: "secret-1" }];
    }, async (client) => {
      await client.secrets.create({ name: "nested", type: "totp", metadata });
      await client.secrets.create({ name: "shorthand", ...browser });
      await client.secrets.create({ name: "empty", type: "op_token", metadata: {} });
      await client.secrets.create({ name: "omitted" });
      await expect(client.secrets.create({ name: "conflict", metadata: { browser }, ...browser }))
        .rejects.toThrow(/allowedOrigins or metadata.browser/);
    });
    expect(received).toEqual([
      { name: "nested", type: "totp", metadata },
      { name: "shorthand", metadata },
      { name: "empty", type: "op_token", metadata: {} },
      { name: "omitted" },
    ]);
  });

  test("the API enforces origin limits and secret-type rules", async () => {
    const requests: unknown[] = [];
    await withApi((_method, _url, body) => {
      requests.push(body);
      return [400, { code: "SECRET_METADATA_INVALID", message: "Invalid origins" }];
    }, async (client) => {
      await expect(client.secrets.create({ name: "empty", allowedOrigins: [] }))
        .rejects.toMatchObject({ code: "SECRET_METADATA_INVALID", statusCode: 400 });
      await expect(client.secrets.create({
        name: "token", type: "op_token", allowedOrigins: ["https://example.test"],
      })).rejects.toMatchObject({ code: "SECRET_METADATA_INVALID", statusCode: 400 });
    });
    expect(requests).toHaveLength(2);
  });

  test("malformed secret metadata is rejected before any key lookup or write", async () => {
    const requests: string[] = [];
    await withApi((_method, url) => {
      requests.push(url);
      return [400, {}];
    }, async (client) => {
      const allowedOrigins = ["https://example.test"];
      const invalid: Record<string, unknown>[] = [
        { metadata: { custom: true, tags: ["local"] } },
        { metadata: { custom: true }, allowedOrigins },
        { metadata: { browser: { allowedOrigins, extra: true } } },
        { metadata: { browser: null } },
        { metadata: { browser: {} } },
        { metadata: { browser: { allowedOrigins: [123] } } },
        { allowedOrigins: "https://example.test" },
      ];
      for (const input of invalid) {
        // Also exercise JavaScript callers without input types.
        await expect(client.secrets.create({ name: "invalid", value: "local", ...input }))
          .rejects.toMatchObject({ code: "invalid_request" });
      }
    });
    expect(requests).toEqual([]);
  });

  test.each([["v4", z.object({ answer: z.string() })], ["v3", z3.object({ answer: z3.string() })]])(
    "serializes frozen reusable %s Zod request schemas without mutation", async (_version, schema) => {
      const received: Array<[string, unknown]> = [];
      const url = "https://example.test";
      const extract = Object.freeze({ urls: [url], schema });
      const formatted = Object.freeze({ type: "json" as const, schema, prompt: "Summarize" });
      const outputs = Object.freeze({ formats: [formatted] });
      Object.freeze(outputs.formats);
      await withApi((_method, path, body) => {
        received.push([path, body]);
        return [200, { jobId: "job-1" }];
      }, async (client) => {
        const fetch = Object.freeze({ url, outputs });
        const batch = Object.freeze({ urls: [url], outputs });
        const crawl = Object.freeze({ url, outputs });
        for (let i = 0; i < 2; i++) {
          await client.extract.start(extract);
          await client.web.fetch(fetch);
          await client.web.batchFetch.start(batch);
          await client.web.crawl.start(crawl);
        }
        expect(extract.schema).toBe(schema);
        expect(formatted.schema).toBe(schema);
      });
      const jsonSchema = expect.objectContaining({ type: "object", properties: { answer: { type: "string" } } });
      const wireOutputs = { formats: [{ type: "json", prompt: "Summarize", schema: jsonSchema }] };
      const expected = [
        ["/api/extract", { urls: [url], schema: jsonSchema }],
        ["/api/web/fetch", { url, outputs: wireOutputs }],
        ["/api/web/batch-fetch", { urls: [url], outputs: wireOutputs }],
        ["/api/web/crawl", { url, outputs: wireOutputs }],
      ];
      expect(received).toEqual([...expected, ...expected]);
    }
  );

  test("plain schemas and empty formats pass through; extract still requires a schema or prompt", async () => {
    const received: unknown[] = [];
    const url = "https://example.test";
    const schema = { type: "object" };
    await withApi((_method, _path, body) => {
      received.push(body);
      return [200, {}];
    }, async (client) => {
      await client.extract.start({ urls: [url], schema });
      await client.extract.start({ urls: [url], prompt: "Summarize" });
      await expect(client.extract.start({ urls: [url] })).rejects.toThrow(/Either schema or prompt/);
      await client.web.fetch({ url, outputs: { formats: [{ type: "json", schema }] } });
      await client.web.batchFetch.start({ urls: [url], outputs: { formats: [] } });
      await client.web.crawl.start({ url });
    });
    expect(received).toEqual([
      { urls: [url], schema }, { urls: [url], prompt: "Summarize" },
      { url, outputs: { formats: [{ type: "json", schema }] } },
      { urls: [url], outputs: { formats: [] } }, { url },
    ]);
  });

  test("sandbox desktop actions post JSON with the runtime token and propagate runtime errors", async () => {
    const requests: unknown[] = [];
    const id = "6f1d3c1e-5b8a-4e6f-9a51-0c2b7f3d9e10";
    const runtimePath = `/sandbox/${id}`;
    let runtimeUrl = "";
    const replies: Array<[number, unknown]> = [
      [200, { success: true, screenshot: "test-screenshot" }],
      [204, undefined],
      [200, { success: false, error: "Action failed" }],
      [400, { code: "invalid_action", message: "Invalid action" }],
    ];
    await withApi((method, path, body, headers) => {
      if (path === `/api${runtimePath}`) {
        return [200, {
          id, status: "active", token: "test-runtime-token", tokenExpiresAt: null,
          runtime: { baseUrl: runtimeUrl, transport: "regional_proxy" },
        }];
      }
      requests.push([method, path, body, headers.authorization, headers["content-type"], headers["x-api-key"]]);
      return replies.shift() ?? [500, { message: "Unexpected runtime request" }];
    }, async (client, baseUrl) => {
      runtimeUrl = `${baseUrl}${runtimePath}`;
      const handle = await client.sandboxes.get(id);
      const action = { action: ComputerAction.SCREENSHOT } as const;
      await expect(handle.computerAction(action)).resolves.toEqual({
        success: true, screenshot: "test-screenshot",
      });
      await expect(handle.computerAction(action)).resolves.toEqual({ success: true });
      await expect(handle.computerAction(action)).resolves.toEqual({
        success: false, error: "Action failed",
      });
      await expect(handle.computerAction(action)).rejects.toMatchObject({
        statusCode: 400, code: "invalid_action", service: "runtime",
      });
    });
    expect(requests).toEqual(Array(4).fill([
      "POST", `${runtimePath}/computer-action`, { action: "screenshot" }, "Bearer test-runtime-token", "application/json", undefined,
    ]));
  });
});
