import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { HyperbrowserClient } from "../../src/client";

const servers: http.Server[] = [];

const serve = async (
  respond: (request: IncomingMessage, response: ServerResponse, attempt: number) => void
) => {
  const urls: URL[] = [];
  const server = http.createServer((request, response) => {
    urls.push(new URL(request.url!, "http://localhost"));
    respond(request, response, urls.length);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const client = new HyperbrowserClient({ apiKey: "k", baseUrl: `http://127.0.0.1:${port}` });
  return { urls, client };
};

const json = (response: ServerResponse, status: number, body: unknown) =>
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

const PERIOD = { start: new Date("2026-12-01T00:00:00Z"), end: "2026-12-02T00:00:00Z" };

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

describe("audit logs", () => {
  test("list sends its filters and returns the page", async () => {
    const page = { events: [], nextCursor: "next" };
    const { client, urls } = await serve((_request, response) => json(response, 200, page));
    const result = await client.auditLogs.list({
      ...PERIOD,
      includeReads: true,
      action: "api-keys.*",
      apiKeyId: undefined,
    });
    expect(result).toEqual(page);
    expect(urls[0].pathname).toBe("/api/audit-logs");
    expect(Object.fromEntries(urls[0].searchParams)).toEqual({
      start: "2026-12-01T00:00:00.000Z",
      end: "2026-12-02T00:00:00.000Z",
      includeReads: "true",
      action: "api-keys.*",
    });
  });
});
