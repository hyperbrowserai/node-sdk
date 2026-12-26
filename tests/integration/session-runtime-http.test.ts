import { afterEach, describe, expect, test } from "vitest";
import { HyperbrowserClient as Hyperbrowser } from "../../src/client";
import { localHTTP } from "../helpers/local-http";

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

const readBody = async (req: NodeJS.ReadableStream): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
};

describe("browser-session runtime HTTP integration", () => {
  test("creates session with privateHosts, connects runtime, and runs root processes", async () => {
    const requests: Array<{
      method?: string;
      url?: string;
      authorization?: string;
      body?: unknown;
    }> = [];

    const server = await localHTTP(async (req, res) => {
      const rawBody = await readBody(req);
      const parsedBody = rawBody ? JSON.parse(rawBody) : undefined;
      requests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        body: parsedBody,
      });

      if (req.method === "POST" && req.url === "/api/session") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "sess-vpn-1",
            teamId: "team-1",
            status: "active",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            sessionUrl: "https://app.hyperbrowser.ai/sessions/sess-vpn-1",
            creditsUsed: null,
            creditBreakdown: {
              creditsUsed: null,
              browserTimeCreditsUsed: null,
              proxyDataCreditsUsed: null,
            },
            wsEndpoint: "wss://connect.test/sess-vpn-1",
            token: "session-token",
            sandboxRuntimeToken: "runtime-token-1",
            launchState: {
              privateHosts: ["internal.corp", "10.0.0.0/8"],
            },
          })
        );
        return;
      }

      if (req.method === "GET" && req.url === "/api/sandbox/sess-vpn-1") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "sess-vpn-1",
            teamId: "team-1",
            status: "active",
            startTime: 1700000000000,
            endTime: null,
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            sessionUrl: "https://app.hyperbrowser.ai/sessions/sess-vpn-1",
            creditsUsed: null,
            region: "us-central",
            duration: 0,
            proxyBytesUsed: 0,
            runtime: {
              transport: "regional_proxy",
              host: server.url,
              baseUrl: `${server.url}/rt/sess-vpn-1`,
            },
            token: "runtime-token-1",
            tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
          })
        );
        return;
      }

      if (req.method === "POST" && req.url === "/rt/sess-vpn-1/sandbox/processes") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          'event: started\ndata: {"id":"proc-1","status":"running","command":"wg-quick up wg0","cwd":"/","started_at":100}\n\n'
        );
        res.write(
          'event: output\ndata: {"seq":1,"stream":"stdout","data":"[#] ip link add wg0 type wireguard\\n","timestamp":101}\n\n'
        );
        res.write(
          'event: done\ndata: {"id":"proc-1","status":"exited","exit_code":0,"stdout":"","stderr":"","started_at":100,"completed_at":102,"last_seq":1}\n\n'
        );
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });
    cleanup.push(server.close);

    const client = new Hyperbrowser({ apiKey: "test-key", baseUrl: server.url });

    const session = await client.sessions.create({
      privateHosts: ["internal.corp", "10.0.0.0/8"],
    });
    expect(session.id).toBe("sess-vpn-1");
    expect(session.sandboxRuntimeToken).toBe("runtime-token-1");

    const runtime = await client.sessions.connectRuntime(session.id);
    const result = await runtime.exec("wg-quick up wg0", { runAs: "root" });

    expect(result.exitCode).toBe(0);
    expect(result.status).toBe("exited");
    expect(result.stdout).toBe("[#] ip link add wg0 type wireguard\n");

    const sessionReq = requests.find((r) => r.url === "/api/session");
    expect(sessionReq?.body).toEqual({ privateHosts: ["internal.corp", "10.0.0.0/8"] });

    const processReq = requests.find((r) => r.url === "/rt/sess-vpn-1/sandbox/processes");
    expect(processReq?.authorization).toBe("Bearer runtime-token-1");
    expect(processReq?.body).toEqual({
      command: "wg-quick up wg0",
      runAs: "root",
    });
  });

  test("refreshes runtime token on 401 and retries process execution", async () => {
    let runtimeFetches = 0;
    let processCalls = 0;
    const seenTokens: Array<string | undefined> = [];

    const server = await localHTTP(async (req, res) => {
      await readBody(req);

      if (req.method === "GET" && req.url === "/api/sandbox/sess-vpn-2") {
        runtimeFetches++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "sess-vpn-2",
            teamId: "team-1",
            status: "active",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            sessionUrl: "https://app.hyperbrowser.ai/sessions/sess-vpn-2",
            creditsUsed: null,
            region: "us-central",
            duration: 0,
            runtime: {
              transport: "regional_proxy",
              host: server.url,
              baseUrl: `${server.url}/rt/sess-vpn-2`,
            },
            token: `token-${runtimeFetches}`,
            tokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
          })
        );
        return;
      }

      if (req.method === "POST" && req.url === "/rt/sess-vpn-2/sandbox/processes") {
        processCalls++;
        seenTokens.push(req.headers.authorization);
        if (processCalls === 1) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "token expired" }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          'event: started\ndata: {"id":"proc-2","status":"running","command":"tailscale status","cwd":"/","started_at":200}\n\n'
        );
        res.write(
          'event: output\ndata: {"seq":1,"stream":"stdout","data":"100.64.0.10\\n","timestamp":201}\n\n'
        );
        res.write(
          'event: done\ndata: {"id":"proc-2","status":"exited","exit_code":0,"stdout":"","stderr":"","started_at":200,"completed_at":202,"last_seq":1}\n\n'
        );
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });
    cleanup.push(server.close);

    const client = new Hyperbrowser({ apiKey: "test-key", baseUrl: server.url });
    const runtime = await client.sessions.connectRuntime("sess-vpn-2");
    const result = await runtime.processes.exec("tailscale status", { runAs: "root" });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("100.64.0.10\n");
    expect(runtimeFetches).toBe(2);
    expect(seenTokens).toEqual(["Bearer token-1", "Bearer token-2"]);
  });
});
