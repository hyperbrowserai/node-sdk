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

  test("secret creation preserves generic metadata and allowedOrigins without changing the input", async () => {
    const received: unknown[] = [];
    const metadata = Object.freeze({ custom: { enabled: true }, tags: ["local"] });
    const browser = { allowedOrigins: ["https://example.test"] };
    await withApi((_method, _url, body) => {
      received.push(body);
      return [200, { id: "secret-1" }];
    }, async (client) => {
      await client.secrets.create({ name: "generic", metadata });
      await client.secrets.create({ name: "merged", metadata, ...browser });
      await client.secrets.create({ name: "empty", metadata: {} });
      await client.secrets.create({ name: "omitted" });
      await expect(client.secrets.create({ name: "conflict", metadata: { browser }, ...browser }))
        .rejects.toThrow(/allowedOrigins or metadata.browser/);
    });
    expect(received).toEqual([
      { name: "generic", metadata },
      { name: "merged", metadata: { ...metadata, browser } },
      { name: "empty", metadata: {} },
      { name: "omitted" },
    ]);
    expect(metadata).not.toHaveProperty("browser");
  });

  test("secret creation forwards metadata and surfaces the API's validation error", async () => {
    const received: unknown[] = [];
    const inputs = [
      { name: "custom", metadata: { custom: true, tags: ["local"] } },
      { name: "nested", metadata: { browser: { allowedOrigins: [], extra: true } } },
      { name: "token", type: "op_token" as const, allowedOrigins: ["https://example.test"] },
    ];
    await withApi((_method, _url, body) => {
      received.push(body);
      return [400, { code: "SECRET_METADATA_INVALID", message: "Invalid metadata" }];
    }, async (client) => {
      for (const input of inputs) {
        await expect(client.secrets.create(input)).rejects.toMatchObject({
          code: "SECRET_METADATA_INVALID", statusCode: 400,
        });
      }
    });
    expect(received).toEqual([
      inputs[0],
      inputs[1],
      { name: "token", type: "op_token", metadata: { browser: { allowedOrigins: inputs[2].allowedOrigins } } },
    ]);
  });

  test("secret creation checks browser structure and omits null metadata members", async () => {
    const received: unknown[] = [];
    await withApi((_method, _url, body) => {
      received.push(body);
      return [200, { id: "secret-1" }];
    }, async (client) => {
      const allowedOrigins = ["https://example.test"];
      await client.secrets.create({
        name: "nested",
        metadata: { tag: null, browser: { allowedOrigins, extra: "kept", unused: null } },
      });
      await client.secrets.create({ name: "null", metadata: { browser: null }, allowedOrigins });
      const invalid: Record<string, unknown>[] = [
        { metadata: [] },
        { metadata: { browser: {} } },
        { metadata: { browser: { allowedOrigins: [123] } } },
        { allowedOrigins: "https://example.test" },
      ];
      for (const input of invalid) {
        await expect(client.secrets.create({ name: "invalid", ...input }))
          .rejects.toMatchObject({ code: "invalid_request" });
      }
    });
    expect(received).toEqual([
      { name: "nested", metadata: { browser: { allowedOrigins: ["https://example.test"], extra: "kept" } } },
      { name: "null", metadata: { browser: { allowedOrigins: ["https://example.test"] } } },
    ]);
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
