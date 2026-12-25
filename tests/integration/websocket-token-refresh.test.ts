import { afterEach, describe, expect, test } from "vitest";
import { WebSocketServer } from "ws";
import { HyperbrowserClient as Hyperbrowser } from "../../src/client";
import { localHTTP } from "../helpers/local-http";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});

/** A runtime whose websockets accept only `accepted`; each detail fetch issues the next token. */
const setup = async (accepted: string) => {
  let issued = 0;
  const handshakes: Array<string | undefined> = [];
  const server = await localHTTP((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/sandbox/s1") {
      issued++;
      res.end(
        JSON.stringify({
          id: "s1",
          teamId: "team-1",
          status: "active",
          region: "us-central",
          runtime: {
            transport: "regional_proxy",
            host: server.url,
            baseUrl: `${server.url}/sandbox/s1`,
          },
          token: `token-${issued}`,
          // Without an expiry only a rejected token triggers a refresh.
          tokenExpiresAt: null,
        })
      );
    } else if (req.url?.includes("/pty/")) {
      res.end(JSON.stringify({ pty: { id: "p", command: "sh", running: true } }));
    } else {
      res.end(JSON.stringify({ watch: { id: "w", path: "/tmp", active: true, lastSeq: 0 } }));
    }
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.server.on("upgrade", (req, socket, head) => {
    handshakes.push(req.headers.authorization);
    if (req.headers.authorization !== `Bearer ${accepted}`) {
      const body = JSON.stringify({ error: "token expired" });
      socket.end(
        `HTTP/1.1 401 Unauthorized\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`
      );
      return;
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      if (req.url?.includes("/files/watch/")) {
        ws.send(JSON.stringify({ type: "done", status: { id: "w", path: "/tmp", active: false } }));
      }
    });
  });
  cleanup.push(async () => {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
    await server.close();
  });
  const client = new Hyperbrowser({ apiKey: "test-key", baseUrl: server.url });
  const runtime = await client.sessions.connectRuntime("s1");
  return { runtime, handshakes, issued: () => issued };
};

describe("runtime websocket token refresh", () => {
  test("terminal attach refreshes a rejected token once", async () => {
    const { runtime, handshakes } = await setup("token-2");
    const terminal = await runtime.terminal.get("p");
    const connection = await terminal.attach();
    await connection.close();
    expect(handshakes).toEqual(["Bearer token-1", "Bearer token-2"]);
  });

  test("file watch refreshes a rejected token once", async () => {
    const { runtime, handshakes } = await setup("token-2");
    const watch = await runtime.files.getWatch("w");
    const types: string[] = [];
    for await (const message of watch.events()) types.push(message.type);
    expect(types).toEqual(["done"]);
    expect(handshakes).toEqual(["Bearer token-1", "Bearer token-2"]);
  });

  test("a token rejected twice fails with the 401", async () => {
    const { runtime, handshakes, issued } = await setup("never");
    const terminal = await runtime.terminal.get("p");
    await expect(terminal.attach()).rejects.toMatchObject({ statusCode: 401 });
    expect(handshakes).toHaveLength(2);
    expect(issued()).toBe(2);
  });
});
