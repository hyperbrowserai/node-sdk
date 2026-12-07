import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";
import fetch from "node-fetch";
import { describe, expect, test, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { HyperbrowserClient } from "../../src/client";
import { openRuntimeWebSocket } from "../../src/sandbox/ws";
import {
  createAgentSelector,
  createTlsAgent,
  resolveTlsPolicy,
  supportsOpenSslGroup,
} from "../../src/tls";
import type { TlsHandshakeEvent } from "../../src/types";
import { generateEcdsaP256Cert, generateRsa2048Cert } from "../helpers/tls-certs";

const execFileAsync = promisify(execFile);

/** IANA TLS supported group IDs. */
const X25519MLKEM768_ID = 0x11ec;
const X25519_ID = 0x001d;

type ClientHelloGroups = {
  groups: number[];
  shares: number[];
};

const readClientHelloGroups = (buf: Buffer): ClientHelloGroups | undefined => {
  if (buf.length < 5) {
    return undefined;
  }
  if (buf[0] !== 0x16) {
    throw new Error(`expected a TLS handshake record, got 0x${(buf[0] ?? 0).toString(16)}`);
  }
  const recordEnd = 5 + buf.readUInt16BE(3);
  if (buf.length < recordEnd) {
    return undefined;
  }

  let offset = 5;
  if (buf[offset] !== 0x01) {
    throw new Error(`expected ClientHello, got handshake type ${buf[offset]}`);
  }
  offset += 4;
  offset += 2 + 32;
  if (offset >= recordEnd) {
    throw new Error("truncated ClientHello");
  }
  const sessionIdLength = buf[offset] ?? 0;
  offset += 1 + sessionIdLength;
  if (offset + 2 > recordEnd) {
    throw new Error("truncated ClientHello cipher suites");
  }
  const cipherSuitesLength = buf.readUInt16BE(offset);
  offset += 2 + cipherSuitesLength;
  if (offset >= recordEnd) {
    throw new Error("truncated ClientHello compression methods");
  }
  const compressionLength = buf[offset] ?? 0;
  offset += 1 + compressionLength;
  if (offset + 2 > recordEnd) {
    throw new Error("truncated ClientHello extensions");
  }
  const extensionsLength = buf.readUInt16BE(offset);
  offset += 2;
  const extensionsEnd = offset + extensionsLength;
  if (extensionsEnd > recordEnd) {
    throw new Error("ClientHello extensions exceed the record");
  }

  const groups: number[] = [];
  const shares: number[] = [];
  while (offset + 4 <= extensionsEnd) {
    const extensionType = buf.readUInt16BE(offset);
    const extensionLength = buf.readUInt16BE(offset + 2);
    offset += 4;
    const extensionEnd = offset + extensionLength;
    if (extensionEnd > extensionsEnd) {
      throw new Error("truncated ClientHello extension");
    }
    if (extensionType === 0x000a && extensionLength >= 2) {
      const listLength = buf.readUInt16BE(offset);
      for (let index = offset + 2; index < offset + 2 + listLength; index += 2) {
        groups.push(buf.readUInt16BE(index));
      }
    } else if (extensionType === 0x0033 && extensionLength >= 2) {
      const listLength = buf.readUInt16BE(offset);
      let cursor = offset + 2;
      const listEnd = offset + 2 + listLength;
      while (cursor + 4 <= listEnd) {
        const group = buf.readUInt16BE(cursor);
        const keyLength = buf.readUInt16BE(cursor + 2);
        shares.push(group);
        cursor += 4 + keyLength;
      }
    }
    offset = extensionEnd;
  }

  return { groups, shares };
};

const withHttpsServer = async <T>(
  serverOptions: tls.TlsOptions,
  run: (port: number) => Promise<T>
): Promise<T> => {
  const server = https.createServer(serverOptions, (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        path: req.url,
        usage: 5,
        remaining: 95,
        limit: 100,
        sessions: [],
        totalCount: 0,
        page: 1,
        perPage: 10,
      })
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Failed to bind loopback HTTPS server");
  }
  try {
    return await run(addr.port);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};

describe("SDK TLS policy & handshake telemetry on loopback", () => {
  const ecCert = generateEcdsaP256Cert();
  const rsaCert = generateRsa2048Cert();
  const runtimeSupportsMlkem = supportsOpenSslGroup("X25519MLKEM768");

  test("preserves Node >=20.20.2 compatibility in package.json engines", () => {
    const packageJson = JSON.parse(
      readFileSync(path.join(__dirname, "../../package.json"), "utf8")
    ) as { engines?: { node?: string } };

    expect(packageJson.engines?.node).toBe(">=20.20.2");
  });

  test("default policy ClientHello offers X25519MLKEM768 first on OpenSSL 3.5+ and X25519 on OpenSSL 3.0", async () => {
    const hellos: ClientHelloGroups[] = [];
    const server = net.createServer((socket) => {
      const chunks: Buffer[] = [];
      socket.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        const parsed = readClientHelloGroups(Buffer.concat(chunks));
        if (!parsed) {
          return;
        }
        hellos.push(parsed);
        socket.destroy();
      });
      socket.on("error", () => undefined);
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      server.close();
      throw new Error("expected the ClientHello listener to bind a TCP port");
    }

    try {
      const client = new HyperbrowserClient({
        apiKey: "test-key",
        baseUrl: `https://127.0.0.1:${address.port}`,
        timeout: 1000,
      });
      await expect(client.team.getCreditInfo()).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }

    expect(hellos.length).toBeGreaterThan(0);
    const expectedFirstGroup = runtimeSupportsMlkem ? X25519MLKEM768_ID : X25519_ID;
    for (const hello of hellos) {
      expect(hello.groups[0], `supported groups ${hello.groups.join(",")}`).toBe(
        expectedFirstGroup
      );
      expect(hello.shares[0], `key shares ${hello.shares.join(",")}`).toBe(expectedFirstGroup);
    }
  });

  test("default policy negotiates X25519MLKEM768 on OpenSSL 3.5+ and emits once-per-connection telemetry", async () => {
    const events: TlsHandshakeEvent[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    try {
      await withHttpsServer(
        {
          key: ecCert.keyPem,
          cert: ecCert.certPem,
          ecdhCurve: runtimeSupportsMlkem ? "X25519MLKEM768:X25519" : "X25519",
        },
        async (port) => {
          const agent = createTlsAgent({
            policy: resolveTlsPolicy(),
            ca: ecCert.certPem,
            onTlsHandshake: (event) => events.push(event),
          });
          try {
            const selector = createAgentSelector(agent);
            const r1 = await fetch(`https://127.0.0.1:${port}/first?token=secret-query`, {
              agent: selector,
              headers: { "x-api-key": "hb_super_secret_key" },
            });
            expect(r1.status).toBe(200);

            // Second request reuses the keepAlive TLS connection — no duplicate handshake event.
            const r2 = await fetch(`https://127.0.0.1:${port}/second`, {
              agent: selector,
              headers: { "x-api-key": "hb_super_secret_key" },
            });
            expect(r2.status).toBe(200);
          } finally {
            agent.destroy();
          }
        }
      );
    } finally {
      expect(logSpy).not.toHaveBeenCalled();
      logSpy.mockRestore();
    }

    expect(events).toHaveLength(1);
    const handshake = events[0]!;
    expect(handshake.event).toBe("tls_handshake");
    expect(handshake.component).toBe("node-sdk");
    expect(handshake.host).toBe("127.0.0.1");
    expect(handshake.tls_version).toBe("TLSv1.3");
    expect(handshake.cipher_suite).toMatch(/^TLS_AES_|^TLS_CHACHA20_/);
    expect(handshake.key_exchange).toBe(runtimeSupportsMlkem ? "X25519MLKEM768" : "X25519");
    expect(handshake.is_pqc).toBe(runtimeSupportsMlkem);
    expect(handshake.cert_sig_alg).toBe("ecdsa-with-SHA256");
    expect(handshake.cert_key_alg).toBe("ECDSA-P256");
    expect(handshake.mtc_indicated).toBe(false);
    expect(JSON.stringify(handshake)).not.toContain("hb_super_secret_key");
    expect(JSON.stringify(handshake)).not.toContain("secret-query");
  });

  test("propagates TCP connect and mid-handshake socket errors immediately under logTls: true without hanging", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      // Reserve an ephemeral port and close it so connecting triggers ECONNREFUSED immediately.
      const closedPort = await new Promise<number>((resolve, reject) => {
        const probe = net.createServer();
        probe.once("error", reject);
        probe.listen(0, "127.0.0.1", () => {
          const addr = probe.address();
          const p = typeof addr === "object" && addr ? addr.port : 0;
          probe.close(() => resolve(p));
        });
      });

      const agent = createTlsAgent({
        policy: resolveTlsPolicy(),
        logTls: true,
      });
      try {
        const start = Date.now();
        await expect(
          fetch(`https://127.0.0.1:${closedPort}/unreachable`, {
            agent: createAgentSelector(agent),
            timeout: 10_000,
          })
        ).rejects.toThrow(/ECONNREFUSED/i);
        expect(Date.now() - start).toBeLessThan(2_000);
      } finally {
        agent.destroy();
      }

      // Mid-handshake socket RST / destroy after ClientHello
      const resetServer = net.createServer((sock) => {
        sock.once("data", () => {
          sock.resetAndDestroy?.();
          sock.destroy();
        });
      });
      await new Promise<void>((resolve, reject) => {
        resetServer.once("error", reject);
        resetServer.listen(0, "127.0.0.1", () => resolve());
      });
      const resetAddr = resetServer.address();
      const resetPort = typeof resetAddr === "object" && resetAddr ? resetAddr.port : 0;

      const resetAgent = createTlsAgent({
        policy: resolveTlsPolicy(),
        logTls: true,
      });
      try {
        const start = Date.now();
        await expect(
          fetch(`https://127.0.0.1:${resetPort}/reset`, {
            agent: createAgentSelector(resetAgent),
            timeout: 10_000,
          })
        ).rejects.toThrow();
        expect(Date.now() - start).toBeLessThan(2_000);
      } finally {
        resetAgent.destroy();
        await new Promise<void>((resolve) => resetServer.close(() => resolve()));
      }
    } finally {
      logSpy.mockRestore();
    }
  });

  test("catches async rejections from onTlsHandshake without failing requests or unhandled rejections", async () => {
    let unhandled: unknown = null;
    let callbackInvocations = 0;
    const onUnhandled = (reason: unknown) => {
      unhandled = reason;
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      await withHttpsServer({ key: ecCert.keyPem, cert: ecCert.certPem }, async (port) => {
        const agent = createTlsAgent({
          policy: resolveTlsPolicy(),
          ca: ecCert.certPem,
          onTlsHandshake: async () => {
            callbackInvocations += 1;
            throw new Error("async telemetry failure");
          },
        });
        try {
          const res = await fetch(`https://127.0.0.1:${port}/async-cb`, {
            agent: createAgentSelector(agent),
          });
          expect(res.status).toBe(200);
          await new Promise((resolve) => setTimeout(resolve, 30));
          expect(callbackInvocations).toBe(1);
          expect(unhandled).toBeNull();
        } finally {
          agent.destroy();
        }
      });
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("applies TLS policy and telemetry across http:// -> https:// redirects and picks up rotated https.globalAgent.options.ca", async () => {
    const originalGlobalCa = https.globalAgent.options.ca;
    // Start with an unrelated RSA CA at client construction time, then rotate globalAgent.options.ca
    // to ecCert BEFORE the request so dynamic global CA lookup and pool-key separation are verified.
    https.globalAgent.options.ca = rsaCert.certPem;

    try {
      await withHttpsServer(
        {
          key: ecCert.keyPem,
          cert: ecCert.certPem,
          ecdhCurve: runtimeSupportsMlkem ? "X25519MLKEM768:X25519" : "X25519",
        },
        async (httpsPort) => {
          const redirectServer = http.createServer((req, res) => {
            res.writeHead(302, { Location: `https://127.0.0.1:${httpsPort}${req.url ?? "/"}` });
            res.end();
          });
          await new Promise<void>((resolve, reject) => {
            redirectServer.once("error", reject);
            redirectServer.listen(0, "127.0.0.1", () => resolve());
          });
          const redirectAddr = redirectServer.address();
          const httpPort = typeof redirectAddr === "object" && redirectAddr ? redirectAddr.port : 0;

          const events: TlsHandshakeEvent[] = [];
          try {
            const client = new HyperbrowserClient({
              apiKey: "test-key",
              baseUrl: `http://127.0.0.1:${httpPort}`,
              onTlsHandshake: (event) => events.push(event),
            });

            // Rotate global CA after client construction: must trust ecCert rather than stale rsaCert!
            https.globalAgent.options.ca = ecCert.certPem;

            const credits = await client.team.getCreditInfo();
            expect(credits).toMatchObject({ usage: 5, remaining: 95 });
            expect(events).toHaveLength(1);
            expect(events[0]!.tls_version).toBe("TLSv1.3");
            expect(events[0]!.key_exchange).toBe(
              runtimeSupportsMlkem ? "X25519MLKEM768" : "X25519"
            );
          } finally {
            await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
          }
        }
      );
    } finally {
      https.globalAgent.options.ca = originalGlobalCa;
    }
  });

  test("preserves custom https.globalAgent instances and deduplicates handshake telemetry across services", async () => {
    const originalGlobalAgent = https.globalAgent;
    const seenRequestOptions: Array<{
      minVersion?: unknown;
      maxVersion?: unknown;
      ecdhCurve?: unknown;
    }> = [];

    class TrackingCustomHttpsAgent extends https.Agent {
      addRequest(req: http.ClientRequest, options: https.RequestOptions): void {
        seenRequestOptions.push({
          minVersion: options.minVersion,
          maxVersion: options.maxVersion,
          ecdhCurve: options.ecdhCurve,
        });
        (
          https.Agent.prototype as unknown as {
            addRequest: (r: http.ClientRequest, o: https.RequestOptions) => void;
          }
        ).addRequest.call(this, req, options);
      }
    }

    const customGlobal = new TrackingCustomHttpsAgent({
      keepAlive: true,
      ca: ecCert.certPem,
    });
    https.globalAgent = customGlobal;

    try {
      await withHttpsServer(
        {
          key: ecCert.keyPem,
          cert: ecCert.certPem,
          ecdhCurve: runtimeSupportsMlkem ? "X25519MLKEM768:X25519" : "X25519",
        },
        async (port) => {
          const events: TlsHandshakeEvent[] = [];
          const client = new HyperbrowserClient({
            apiKey: "test-key",
            baseUrl: `https://127.0.0.1:${port}`,
            tlsPolicy: { "v1.3": "*" },
            onTlsHandshake: (event) => events.push(event),
          });

          await client.team.getCreditInfo();
          await client.team.getCreditInfo();
          await client.sessions.list();

          expect(seenRequestOptions).toHaveLength(3);
          expect(seenRequestOptions[0]).toMatchObject({
            minVersion: "TLSv1.3",
            maxVersion: "TLSv1.3",
            ecdhCurve: runtimeSupportsMlkem
              ? "X25519MLKEM768:X25519:P-256:P-384"
              : "X25519:P-256:P-384",
          });
          // Reusing the same keepAlive socket across both repeated and cross-service calls emits only once
          expect(events).toHaveLength(1);
          expect(events[0]!.tls_version).toBe("TLSv1.3");
          expect(events[0]!.key_exchange).toBe(runtimeSupportsMlkem ? "X25519MLKEM768" : "X25519");
          expect(events[0]!.is_pqc).toBe(runtimeSupportsMlkem);
        }
      );
    } finally {
      https.globalAgent = originalGlobalAgent;
      customGlobal.destroy();
    }
  });

  test("enforces resolved TLS policy over conflicting custom config.agent TLS options and rejects plain http.Agent on https:", async () => {
    const negotiatedOnServer: Array<string | null> = [];
    const server = https.createServer({ key: ecCert.keyPem, cert: ecCert.certPem }, (req, res) => {
      negotiatedOnServer.push((req.socket as tls.TLSSocket).getProtocol());
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ usage: 1, remaining: 99, limit: 100 }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const downgradeAgent = new https.Agent({
      keepAlive: false,
      maxVersion: "TLSv1.2",
      ca: ecCert.certPem,
    });
    const plainHttpAgent = new http.Agent();

    try {
      // Plain http.Agent on an https: destination is rejected before any TCP bytes reach the server
      const badClient = new HyperbrowserClient({
        apiKey: "hb_never_cleartext",
        baseUrl: `https://127.0.0.1:${port}`,
        agent: plainHttpAgent,
      });
      await expect(badClient.team.getCreditInfo()).rejects.toThrow(/config\.agent protocol/i);
      expect(negotiatedOnServer).toHaveLength(0);

      // Custom https.Agent with maxVersion: TLSv1.2 is governed by client's {"v1.3": "*"} policy -> negotiates TLSv1.3!
      const strictClient = new HyperbrowserClient({
        apiKey: "test-key",
        baseUrl: `https://127.0.0.1:${port}`,
        tlsPolicy: { "v1.3": "*" },
        agent: downgradeAgent,
      });
      await strictClient.team.getCreditInfo();
      expect(negotiatedOnServer).toEqual(["TLSv1.3"]);
    } finally {
      downgradeAgent.destroy();
      plainHttpAgent.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Against a TLS 1.2-only server: {"v1.3": "*"} with custom agent fails, while default policy succeeds with TLSv1.2
    await withHttpsServer(
      {
        key: ecCert.keyPem,
        cert: ecCert.certPem,
        minVersion: "TLSv1.2",
        maxVersion: "TLSv1.2",
      },
      async (tls12Port) => {
        const customAgent = new https.Agent({ keepAlive: false, ca: ecCert.certPem });
        try {
          const strict13Client = new HyperbrowserClient({
            apiKey: "test-key",
            baseUrl: `https://127.0.0.1:${tls12Port}`,
            tlsPolicy: { "v1.3": "*" },
            agent: customAgent,
          });
          await expect(strict13Client.team.getCreditInfo()).rejects.toThrow();

          const events: TlsHandshakeEvent[] = [];
          const defaultClient = new HyperbrowserClient({
            apiKey: "test-key",
            baseUrl: `https://127.0.0.1:${tls12Port}`,
            agent: customAgent,
            onTlsHandshake: (event) => events.push(event),
          });
          await defaultClient.team.getCreditInfo();
          expect(events).toHaveLength(1);
          expect(events[0]!.tls_version).toBe("TLSv1.2");
        } finally {
          customAgent.destroy();
        }
      }
    );
  });

  test("preserves Node tls.connect(port, host, options) option precedence when telemetry is enabled", async () => {
    await withHttpsServer({ key: ecCert.keyPem, cert: ecCert.certPem }, async (realPort) => {
      class PositionalConnectAgent extends https.Agent {
        createConnection(): net.Socket {
          // Positional port 1 / host "invalid.invalid" must be overridden by options.port / options.host
          return tls.connect(1, "invalid.invalid", {
            port: realPort,
            host: "127.0.0.1",
            ca: ecCert.certPem,
            servername: "localhost",
          });
        }
      }

      const posAgent = new PositionalConnectAgent({ keepAlive: false });
      const events: TlsHandshakeEvent[] = [];
      try {
        const client = new HyperbrowserClient({
          apiKey: "test-key",
          baseUrl: `https://127.0.0.1:${realPort}`,
          agent: posAgent,
          onTlsHandshake: (e) => events.push(e),
        });
        const credits = await client.team.getCreditInfo();
        expect(credits).toMatchObject({ usage: 5, remaining: 95 });
        expect(events).toHaveLength(1);
        expect(events[0]!.tls_version).toBe("TLSv1.3");
      } finally {
        posAgent.destroy();
      }
    });
  });

  test("default policy falls back cleanly to classical TLS 1.3 (X25519 / P-256) and ECDHE TLS 1.2", async () => {
    const events: TlsHandshakeEvent[] = [];

    // 1. Classical TLS 1.3 P-256 server (triggers HelloRetryRequest when client offers X25519MLKEM768 key share)
    await withHttpsServer(
      { key: ecCert.keyPem, cert: ecCert.certPem, ecdhCurve: "P-256" },
      async (port) => {
        const agent = createTlsAgent({
          policy: resolveTlsPolicy(),
          ca: ecCert.certPem,
          onTlsHandshake: (event) => events.push(event),
        });
        try {
          const res = await fetch(`https://127.0.0.1:${port}/p256`, {
            agent: createAgentSelector(agent),
          });
          expect(res.status).toBe(200);
        } finally {
          agent.destroy();
        }
      }
    );

    // 2. ECDHE AEAD TLS 1.2 server with RSA certificate
    await withHttpsServer(
      {
        key: rsaCert.keyPem,
        cert: rsaCert.certPem,
        minVersion: "TLSv1.2",
        maxVersion: "TLSv1.2",
        ecdhCurve: "X25519",
      },
      async (port) => {
        const agent = createTlsAgent({
          policy: resolveTlsPolicy(),
          ca: rsaCert.certPem,
          onTlsHandshake: (event) => events.push(event),
        });
        try {
          const res = await fetch(`https://127.0.0.1:${port}/tls12`, {
            agent: createAgentSelector(agent),
          });
          expect(res.status).toBe(200);
        } finally {
          agent.destroy();
        }
      }
    );

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      tls_version: "TLSv1.3",
      key_exchange: "P-256",
      is_pqc: false,
      cert_sig_alg: "ecdsa-with-SHA256",
      mtc_indicated: false,
    });
    expect(events[1]).toMatchObject({
      tls_version: "TLSv1.2",
      key_exchange: "X25519",
      is_pqc: false,
      cert_sig_alg: "sha256WithRSAEncryption",
      cert_key_alg: "RSA-2048",
      mtc_indicated: false,
    });
    expect(events[1]!.cipher_suite).toMatch(/^ECDHE-RSA-.*(GCM|CHACHA20)/);
  });

  test("rejects static-RSA TLS 1.2 servers under default Cloudflare-parity policy", async () => {
    await withHttpsServer(
      {
        key: rsaCert.keyPem,
        cert: rsaCert.certPem,
        minVersion: "TLSv1.2",
        maxVersion: "TLSv1.2",
        ciphers: "AES128-GCM-SHA256:AES256-GCM-SHA384:AES128-SHA",
      },
      async (port) => {
        const agent = createTlsAgent({
          policy: resolveTlsPolicy(),
          ca: rsaCert.certPem,
        });
        try {
          await expect(
            fetch(`https://127.0.0.1:${port}/static-rsa`, {
              agent: createAgentSelector(agent),
            })
          ).rejects.toThrow();
        } finally {
          agent.destroy();
        }
      }
    );
  });

  test('enforces {"v1.3": "*"} by rejecting TLS 1.2 servers and enforces {"v1.3": ["X25519MLKEM768"]} against classical TLS 1.3', async () => {
    await withHttpsServer(
      {
        key: ecCert.keyPem,
        cert: ecCert.certPem,
        minVersion: "TLSv1.2",
        maxVersion: "TLSv1.2",
      },
      async (port) => {
        const agent = createTlsAgent({
          policy: resolveTlsPolicy({ "v1.3": "*" }),
          ca: ecCert.certPem,
        });
        try {
          await expect(
            fetch(`https://127.0.0.1:${port}/no-tls12`, {
              agent: createAgentSelector(agent),
            })
          ).rejects.toThrow();
        } finally {
          agent.destroy();
        }
      }
    );

    if (!runtimeSupportsMlkem) {
      expect(() => resolveTlsPolicy({ "v1.3": ["X25519MLKEM768"] })).toThrow(
        /X25519MLKEM768.*not supported/i
      );
      return;
    }

    // Strict PQC policy succeeds against X25519MLKEM768 TLS 1.3 server
    await withHttpsServer(
      {
        key: ecCert.keyPem,
        cert: ecCert.certPem,
        ecdhCurve: "X25519MLKEM768",
      },
      async (port) => {
        const events: TlsHandshakeEvent[] = [];
        const agent = createTlsAgent({
          policy: resolveTlsPolicy({ "v1.3": ["X25519MLKEM768"] }),
          ca: ecCert.certPem,
          onTlsHandshake: (e) => events.push(e),
        });
        try {
          const res = await fetch(`https://127.0.0.1:${port}/pqc-only`, {
            agent: createAgentSelector(agent),
          });
          expect(res.status).toBe(200);
          expect(events).toHaveLength(1);
          expect(events[0]!.key_exchange).toBe("X25519MLKEM768");
          expect(events[0]!.is_pqc).toBe(true);
        } finally {
          agent.destroy();
        }
      }
    );

    // Strict PQC policy rejects classical X25519-only TLS 1.3 server
    await withHttpsServer(
      {
        key: ecCert.keyPem,
        cert: ecCert.certPem,
        ecdhCurve: "X25519",
      },
      async (port) => {
        const agent = createTlsAgent({
          policy: resolveTlsPolicy({ "v1.3": ["X25519MLKEM768"] }),
          ca: ecCert.certPem,
        });
        try {
          await expect(
            fetch(`https://127.0.0.1:${port}/classical-only`, {
              agent: createAgentSelector(agent),
            })
          ).rejects.toThrow();
        } finally {
          agent.destroy();
        }
      }
    );
  });

  test("applies TLS policy and handshake telemetry to runtime WebSocket (wss://) connections", async () => {
    const server = https.createServer({
      key: ecCert.keyPem,
      cert: ecCert.certPem,
      ecdhCurve: runtimeSupportsMlkem ? "X25519MLKEM768:X25519" : "X25519",
    });
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      ws.send(JSON.stringify({ ready: true }));
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("Failed to bind WSS server");
    }

    const events: TlsHandshakeEvent[] = [];
    const agent = createTlsAgent({
      policy: resolveTlsPolicy({ "v1.3": "*" }),
      ca: ecCert.certPem,
      onTlsHandshake: (event) => events.push(event),
    });

    try {
      const ws = await openRuntimeWebSocket(
        { url: `wss://127.0.0.1:${addr.port}/sandbox/pty/1/ws?sessionId=sbx_secret` },
        { Authorization: "Bearer super-secret-runtime-token" },
        { httpsAgent: agent }
      );
      const message = await new Promise<string>((resolve, reject) => {
        ws.once("message", (data) => resolve(data.toString()));
        ws.once("error", reject);
        ws.resume();
      });
      expect(JSON.parse(message)).toEqual({ ready: true });
      ws.close();
      if (ws.readyState !== WebSocket.CLOSED) {
        ws.terminate();
      }
    } finally {
      agent.destroy();
      wss.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    expect(events).toHaveLength(1);
    expect(events[0]!.tls_version).toBe("TLSv1.3");
    expect(events[0]!.key_exchange).toBe(runtimeSupportsMlkem ? "X25519MLKEM768" : "X25519");
    expect(events[0]!.is_pqc).toBe(runtimeSupportsMlkem);
    expect(JSON.stringify(events[0])).not.toContain("super-secret-runtime-token");
    expect(JSON.stringify(events[0])).not.toContain("sbx_secret");
  });

  test("HyperbrowserClient end-to-end with HYPERBROWSER_LOG_TLS=1 logs structured JSON without secrets", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hb-node-sdk-tls-"));
    const caPath = path.join(tmpDir, "ca.pem");
    writeFileSync(caPath, ecCert.certPem, "utf8");

    const server = https.createServer(
      {
        key: ecCert.keyPem,
        cert: ecCert.certPem,
        ecdhCurve: runtimeSupportsMlkem ? "X25519MLKEM768:X25519" : "X25519",
      },
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            usage: 10,
            remaining: 90,
            limit: 100,
          })
        );
      }
    );

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      rmSync(tmpDir, { recursive: true, force: true });
      throw new Error("Failed to bind HTTPS server");
    }

    try {
      const srcIndexPath = path.join(__dirname, "../../src/index.ts");
      const script = `
        const { Hyperbrowser } = require(${JSON.stringify(srcIndexPath)});
        (async () => {
          const client = new Hyperbrowser({
            apiKey: "hb_secret_live_key_12345",
            baseUrl: "https://127.0.0.1:${addr.port}",
          });
          await client.team.getCreditInfo();
          await client.team.getCreditInfo();
        })().catch((err) => {
          console.error(err);
          process.exit(1);
        });
      `;

      const { stdout } = await execFileAsync(
        process.execPath,
        ["-r", "ts-node/register/transpile-only", "-e", script],
        {
          cwd: path.join(__dirname, "../.."),
          env: {
            ...process.env,
            NODE_EXTRA_CA_CERTS: caPath,
            HYPERBROWSER_LOG_TLS: "1",
            HYPERBROWSER_TLS_POLICY: JSON.stringify({ "v1.3": "*" }),
          },
        }
      );

      const lines = stdout
        .trim()
        .split("\n")
        .filter((line) => line.trim().length > 0);
      expect(lines).toHaveLength(1);
      expect(stdout).not.toContain("hb_secret_live_key_12345");

      const parsed = JSON.parse(lines[0]!) as TlsHandshakeEvent;
      expect(parsed).toMatchObject({
        event: "tls_handshake",
        component: "node-sdk",
        host: "127.0.0.1",
        port: addr.port,
        tls_version: "TLSv1.3",
        key_exchange: runtimeSupportsMlkem ? "X25519MLKEM768" : "X25519",
        is_pqc: runtimeSupportsMlkem,
        cert_sig_alg: "ecdsa-with-SHA256",
        mtc_indicated: false,
      });
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("routes http: and http:->https: redirects through dual-protocol proxy config.agent + URL.searchParams selector and reports X25519MLKEM768", async () => {
    await withHttpsServer(
      {
        key: ecCert.keyPem,
        cert: ecCert.certPem,
        ecdhCurve: runtimeSupportsMlkem ? "X25519MLKEM768:X25519" : "X25519",
      },
      async (httpsPort) => {
        let directOriginHttpHits = 0;
        const originHttp = http.createServer((req, res) => {
          if (req.headers["x-via-proxy"] !== "1") {
            directOriginHttpHits += 1;
          }
          res.writeHead(302, {
            Location: `https://127.0.0.1:${httpsPort}${req.url ?? "/"}?redirected=1`,
          });
          res.end();
        });
        await new Promise<void>((resolve, reject) => {
          originHttp.once("error", reject);
          originHttp.listen(0, "127.0.0.1", () => resolve());
        });
        const originAddr = originHttp.address();
        const originHttpPort = typeof originAddr === "object" && originAddr ? originAddr.port : 0;

        let proxyHttpRequests = 0;
        let proxyConnectRequests = 0;
        const activeTunnelSockets = new Set<{ destroy(): unknown }>();
        const proxyServer = http.createServer((req, res) => {
          proxyHttpRequests += 1;
          const targetUrl = new URL(req.url ?? "/", `http://${req.headers.host}`);
          const upstreamReq = http.request(
            targetUrl,
            {
              method: req.method,
              headers: { ...req.headers, "x-via-proxy": "1" },
            },
            (upstreamRes) => {
              res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
              upstreamRes.pipe(res);
            }
          );
          req.pipe(upstreamReq);
        });
        proxyServer.on("connect", (req, clientSocket, head) => {
          proxyConnectRequests += 1;
          activeTunnelSockets.add(clientSocket);
          const [targetHost, targetPort] = (req.url ?? "").split(":");
          const upstream = net.connect(Number(targetPort), targetHost || "127.0.0.1", () => {
            clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (head.length > 0) {
              upstream.write(head);
            }
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
          });
          activeTunnelSockets.add(upstream);
          upstream.on("error", () => clientSocket.destroy());
          clientSocket.on("error", () => upstream.destroy());
        });

        await new Promise<void>((resolve, reject) => {
          proxyServer.once("error", reject);
          proxyServer.listen(0, "127.0.0.1", () => resolve());
        });
        const proxyAddr = proxyServer.address();
        const proxyPort = typeof proxyAddr === "object" && proxyAddr ? proxyAddr.port : 0;

        // Dual-protocol proxy agent with protocol === undefined (matching proxy-agent / agent-base)
        // that forwards http: via HTTP proxy and tunnels https: via CONNECT!
        class DualHopProxyAgent extends http.Agent {
          constructor(opts?: http.AgentOptions) {
            super(opts);
            (this as http.Agent & { protocol?: string }).protocol = undefined;
          }

          addRequest(req: http.ClientRequest, options: https.RequestOptions): void {
            const isHttps =
              options.protocol === "https:" ||
              (options as { _defaultAgent?: { protocol?: string } })._defaultAgent?.protocol ===
                "https:";
            if (!isHttps) {
              req.path = `http://${options.hostname || options.host}:${options.port}${req.path}`;
              const httpOpts: http.RequestOptions = {
                ...options,
                protocol: "http:",
                host: "127.0.0.1",
                hostname: "127.0.0.1",
                port: proxyPort,
              };
              (
                http.Agent.prototype as unknown as {
                  addRequest: (r: http.ClientRequest, o: http.RequestOptions) => void;
                }
              ).addRequest.call(http.globalAgent, req, httpOpts);
              return;
            }

            const proxySock = net.connect(proxyPort, "127.0.0.1", () => {
              const authority = `${options.hostname || options.host}:${options.port}`;
              proxySock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
              let headerBuf = "";
              const onData = (chunk: Buffer) => {
                headerBuf += chunk.toString("latin1");
                if (!headerBuf.includes("\r\n\r\n")) {
                  return;
                }
                proxySock.off("data", onData);
                proxySock.pause();
                const tlsSock = tls.connect({
                  ...(options as tls.ConnectionOptions),
                  socket: proxySock,
                  ca: ecCert.certPem,
                  servername: "localhost",
                });
                req.onSocket(tlsSock);
              };
              proxySock.on("data", onData);
            });
            activeTunnelSockets.add(proxySock);
            proxySock.on("error", (err) => req.destroy(err));
          }
        }

        const proxyAgent = new DualHopProxyAgent({ keepAlive: false });
        const events: TlsHandshakeEvent[] = [];
        const selectorSeenHops: Array<{ protocol: string; redirected: string | null }> = [];

        try {
          const client = new HyperbrowserClient({
            apiKey: "hb_proxy_test_key",
            baseUrl: `http://127.0.0.1:${originHttpPort}`,
            timeout: 5_000,
            agent: (url) => {
              expect(url).toBeInstanceOf(URL);
              selectorSeenHops.push({
                protocol: url.protocol,
                redirected: url.searchParams.get("redirected"),
              });
              return proxyAgent;
            },
            onTlsHandshake: (event) => events.push(event),
          });

          const credits = await client.team.getCreditInfo();
          expect(credits).toMatchObject({ usage: 5, remaining: 95 });
          expect(selectorSeenHops).toEqual([
            { protocol: "http:", redirected: null },
            { protocol: "https:", redirected: "1" },
          ]);
          expect(directOriginHttpHits).toBe(0);
          expect(proxyHttpRequests).toBe(1);
          expect(proxyConnectRequests).toBe(1);
          expect(events).toHaveLength(1);
          expect(events[0]!.tls_version).toBe("TLSv1.3");
          expect(events[0]!.key_exchange).toBe(runtimeSupportsMlkem ? "X25519MLKEM768" : "X25519");
          expect(events[0]!.is_pqc).toBe(runtimeSupportsMlkem);
        } finally {
          proxyAgent.destroy();
          for (const sock of activeTunnelSockets) {
            sock.destroy();
          }
          proxyServer.closeAllConnections?.();
          originHttp.closeAllConnections?.();
          await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
          await new Promise<void>((resolve) => originHttp.close(() => resolve()));
        }
      }
    );
  });

  test("reports X25519MLKEM768 PQC telemetry over Node built-in NODE_USE_ENV_PROXY=1 CONNECT tunnels", async () => {
    // NODE_USE_ENV_PROXY was added in Node 22.21+; check runtime support first.
    const probeAgent = new https.Agent({
      proxyEnv: { HTTPS_PROXY: "http://127.0.0.1:9" },
    } as https.AgentOptions);
    const supportsNodeProxyEnv = Object.getOwnPropertySymbols(probeAgent).some(
      (sym) =>
        sym.description === "kProxyConfig" &&
        Boolean((probeAgent as unknown as Record<symbol, unknown>)[sym])
    );
    probeAgent.destroy();
    if (!supportsNodeProxyEnv) {
      return;
    }

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "hb-env-proxy-tls-"));
    const caPath = path.join(tmpDir, "ca.pem");
    writeFileSync(caPath, ecCert.certPem, "utf8");

    let connectCount = 0;
    const envTunnelSockets = new Set<{ destroy(): unknown }>();
    const proxyServer = http.createServer();
    proxyServer.on("connect", (req, clientSocket, head) => {
      connectCount += 1;
      envTunnelSockets.add(clientSocket);
      const [targetHost, targetPort] = (req.url ?? "").split(":");
      const upstream = net.connect(Number(targetPort), targetHost || "127.0.0.1", () => {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      envTunnelSockets.add(upstream);
      upstream.on("error", () => clientSocket.destroy());
      clientSocket.on("error", () => upstream.destroy());
    });

    await new Promise<void>((resolve, reject) => {
      proxyServer.once("error", reject);
      proxyServer.listen(0, "127.0.0.1", () => resolve());
    });
    const proxyAddr = proxyServer.address();
    const proxyPort = typeof proxyAddr === "object" && proxyAddr ? proxyAddr.port : 0;

    try {
      await withHttpsServer(
        {
          key: ecCert.keyPem,
          cert: ecCert.certPem,
          ecdhCurve: runtimeSupportsMlkem ? "X25519MLKEM768:X25519" : "X25519",
        },
        async (httpsPort) => {
          const srcIndexPath = path.join(__dirname, "../../src/index.ts");
          const script = `
            const { Hyperbrowser } = require(${JSON.stringify(srcIndexPath)});
            (async () => {
              const client = new Hyperbrowser({
                apiKey: "hb_env_proxy_secret",
                baseUrl: "https://127.0.0.1:${httpsPort}",
              });
              await client.team.getCreditInfo();
              await client.team.getCreditInfo();
            })().catch((err) => {
              console.error(err);
              process.exit(1);
            });
          `;

          const { stdout } = await execFileAsync(
            process.execPath,
            ["-r", "ts-node/register/transpile-only", "-e", script],
            {
              cwd: path.join(__dirname, "../.."),
              env: {
                ...process.env,
                NODE_EXTRA_CA_CERTS: caPath,
                NODE_USE_ENV_PROXY: "1",
                HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
                https_proxy: `http://127.0.0.1:${proxyPort}`,
                NO_PROXY: "",
                no_proxy: "",
                HYPERBROWSER_LOG_TLS: "1",
              },
            }
          );

          expect(connectCount).toBe(1);
          const lines = stdout
            .trim()
            .split("\n")
            .filter((line) => line.trim().length > 0);
          expect(lines).toHaveLength(1);
          expect(stdout).not.toContain("hb_env_proxy_secret");

          const parsed = JSON.parse(lines[0]!) as TlsHandshakeEvent;
          expect(parsed).toMatchObject({
            event: "tls_handshake",
            component: "node-sdk",
            host: "127.0.0.1",
            port: httpsPort,
            tls_version: "TLSv1.3",
            key_exchange: runtimeSupportsMlkem ? "X25519MLKEM768" : "X25519",
            is_pqc: runtimeSupportsMlkem,
            cert_sig_alg: "ecdsa-with-SHA256",
            mtc_indicated: false,
          });
        }
      );
    } finally {
      for (const sock of envTunnelSockets) {
        sock.destroy();
      }
      proxyServer.closeAllConnections?.();
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("delegated custom https.Agent with explicit secureContext or pooled sockets fails closed on group/version/cipher violations before sending HTTP bytes", async () => {
    let serverReceivedRequests = 0;
    let serverReceivedPlaintextBytes = 0;

    const server = https.createServer(
      {
        key: ecCert.keyPem,
        cert: ecCert.certPem,
        ecdhCurve: runtimeSupportsMlkem ? "X25519MLKEM768:X25519:P-256" : "X25519:P-256",
      },
      (_req, res) => {
        serverReceivedRequests += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ usage: 1, remaining: 99, limit: 100 }));
      }
    );
    server.on("secureConnection", (tlsSock) => {
      tlsSock.on("data", (chunk: Buffer) => {
        serverReceivedPlaintextBytes += chunk.length;
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      // 1. Explicit secureContext capped at TLSv1.2 rejected under {"v1.3": "*"} before sending HTTP bytes
      const tls12ContextAgent = new https.Agent({
        keepAlive: false,
        secureContext: tls.createSecureContext({
          maxVersion: "TLSv1.2",
          ca: ecCert.certPem,
        }),
      });
      try {
        const client = new HyperbrowserClient({
          apiKey: "hb_secret_never_sent",
          baseUrl: `https://127.0.0.1:${port}`,
          tlsPolicy: { "v1.3": "*" },
          agent: tls12ContextAgent,
        });
        await expect(client.team.getCreditInfo()).rejects.toThrow(/negotiated "TLSv1\.2"/i);
        await new Promise((r) => setTimeout(r, 25));
        expect(serverReceivedRequests).toBe(0);
        expect(serverReceivedPlaintextBytes).toBe(0);
      } finally {
        tls12ContextAgent.destroy();
      }

      // 2. Explicit secureContext allowing only classical P-256 rejected under {"v1.3": ["X25519"]} before sending HTTP bytes
      const p256ContextAgent = new https.Agent({
        keepAlive: false,
        secureContext: tls.createSecureContext({
          ecdhCurve: "P-256",
          ca: ecCert.certPem,
        }),
      });
      try {
        const client = new HyperbrowserClient({
          apiKey: "hb_secret_never_sent",
          baseUrl: `https://127.0.0.1:${port}`,
          tlsPolicy: { "v1.3": ["X25519"] },
          agent: p256ContextAgent,
        });
        await expect(client.team.getCreditInfo()).rejects.toThrow(
          /negotiated key-exchange group "P-256"/i
        );
        await new Promise((r) => setTimeout(r, 25));
        expect(serverReceivedRequests).toBe(0);
        expect(serverReceivedPlaintextBytes).toBe(0);
      } finally {
        p256ContextAgent.destroy();
      }

      // 3. Pre-warmed keepAlive socket on P-256 in a host-pooled custom agent is rejected before sending HTTP bytes
      class HostPooledAgent extends https.Agent {
        getName(): string {
          return "host-only-pool-key";
        }
      }
      const sharedKeepAliveAgent = new HostPooledAgent({
        keepAlive: true,
        ecdhCurve: "P-256",
        ca: ecCert.certPem,
      });
      try {
        // Warm the pool outside the strict client so freeSockets holds an open P-256 TLSSocket
        await new Promise<void>((resolve, reject) => {
          https
            .get(`https://127.0.0.1:${port}/warm`, { agent: sharedKeepAliveAgent }, (res) => {
              res.resume();
              res.on("end", () => resolve());
            })
            .on("error", reject);
        });
        const requestsAfterWarm = serverReceivedRequests;
        const bytesAfterWarm = serverReceivedPlaintextBytes;

        const strictX25519Client = new HyperbrowserClient({
          apiKey: "hb_secret_never_sent",
          baseUrl: `https://127.0.0.1:${port}`,
          tlsPolicy: { "v1.3": ["X25519"] },
          agent: sharedKeepAliveAgent,
        });
        await expect(strictX25519Client.team.getCreditInfo()).rejects.toThrow(
          /negotiated key-exchange group "P-256"/i
        );
        await new Promise((r) => setTimeout(r, 25));
        expect(serverReceivedRequests).toBe(requestsAfterWarm);
        expect(serverReceivedPlaintextBytes).toBe(bytesAfterWarm);
      } finally {
        sharedKeepAliveAgent.destroy();
      }

      // 4. On OpenSSL 3.5+, explicit secureContext with classical X25519 fails closed under {"v1.3": ["X25519MLKEM768"]}
      //    while explicit secureContext with X25519MLKEM768 succeeds (even with logTls: false)!
      if (runtimeSupportsMlkem) {
        const classicalContextAgent = new https.Agent({
          keepAlive: false,
          secureContext: tls.createSecureContext({
            ecdhCurve: "X25519",
            ca: ecCert.certPem,
          }),
        });
        try {
          const requestsBefore = serverReceivedRequests;
          const bytesBefore = serverReceivedPlaintextBytes;
          const pqcPinnedClient = new HyperbrowserClient({
            apiKey: "hb_secret_never_sent",
            baseUrl: `https://127.0.0.1:${port}`,
            tlsPolicy: { "v1.3": ["X25519MLKEM768"] },
            agent: classicalContextAgent,
          });
          await expect(pqcPinnedClient.team.getCreditInfo()).rejects.toThrow(
            /negotiated key-exchange group "X25519"/i
          );
          await new Promise((r) => setTimeout(r, 25));
          expect(serverReceivedRequests).toBe(requestsBefore);
          expect(serverReceivedPlaintextBytes).toBe(bytesBefore);
        } finally {
          classicalContextAgent.destroy();
        }

        const pqcContextAgent = new https.Agent({
          keepAlive: true,
          secureContext: tls.createSecureContext({
            ecdhCurve: "X25519MLKEM768",
            ca: ecCert.certPem,
          }),
        });
        try {
          const pqcOkClient = new HyperbrowserClient({
            apiKey: "test-key",
            baseUrl: `https://127.0.0.1:${port}`,
            tlsPolicy: { "v1.3": ["X25519MLKEM768"] },
            agent: pqcContextAgent,
          });
          await expect(pqcOkClient.team.getCreditInfo()).resolves.toMatchObject({
            usage: 1,
            remaining: 99,
          });
          // Second keepAlive request on the validated PQC socket also succeeds
          await expect(pqcOkClient.team.getCreditInfo()).resolves.toMatchObject({
            usage: 1,
            remaining: 99,
          });
        } finally {
          pqcContextAgent.destroy();
        }
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // 5. Explicit secureContext forcing static-RSA TLS 1.2 fails closed before sending HTTP bytes under default policy
    let staticRsaBytes = 0;
    const rsaServer = https.createServer(
      {
        key: rsaCert.keyPem,
        cert: rsaCert.certPem,
        minVersion: "TLSv1.2",
        maxVersion: "TLSv1.2",
        ciphers: "AES128-GCM-SHA256",
      },
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ usage: 1, remaining: 99, limit: 100 }));
      }
    );
    rsaServer.on("secureConnection", (tlsSock) => {
      tlsSock.on("data", (chunk: Buffer) => {
        staticRsaBytes += chunk.length;
      });
    });
    await new Promise<void>((resolve, reject) => {
      rsaServer.once("error", reject);
      rsaServer.listen(0, "127.0.0.1", () => resolve());
    });
    const rsaAddr = rsaServer.address();
    const rsaPort = typeof rsaAddr === "object" && rsaAddr ? rsaAddr.port : 0;

    const staticRsaContextAgent = new https.Agent({
      keepAlive: false,
      secureContext: tls.createSecureContext({
        minVersion: "TLSv1.2",
        maxVersion: "TLSv1.2",
        ciphers: "AES128-GCM-SHA256",
        ca: rsaCert.certPem,
      }),
    });
    try {
      const client = new HyperbrowserClient({
        apiKey: "hb_secret_never_sent",
        baseUrl: `https://127.0.0.1:${rsaPort}`,
        agent: staticRsaContextAgent,
      });
      await expect(client.team.getCreditInfo()).rejects.toThrow(
        /negotiated cipher "AES128-GCM-SHA256"/i
      );
      await new Promise((r) => setTimeout(r, 25));
      expect(staticRsaBytes).toBe(0);
    } finally {
      staticRsaContextAgent.destroy();
      rsaServer.closeAllConnections?.();
      await new Promise<void>((resolve) => rsaServer.close(() => resolve()));
    }
  });

  test("does not leak session listeners or emit MaxListenersExceededWarning across 20 pooled delegated requests", async () => {
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => {
      warnings.push(warning);
    };
    process.on("warning", onWarning);

    let capturedSocket: tls.TLSSocket | undefined;
    class InspectableKeepAliveAgent extends https.Agent {
      createConnection(
        options: tls.ConnectionOptions,
        callback?: (err: Error | null, stream: net.Socket) => void
      ): net.Socket {
        const sock = (
          https.Agent.prototype as unknown as {
            createConnection: (
              o: tls.ConnectionOptions,
              cb?: (err: Error | null, stream: net.Socket) => void
            ) => net.Socket;
          }
        ).createConnection.call(this, options, callback);
        capturedSocket = sock as tls.TLSSocket;
        return sock;
      }
    }

    try {
      await withHttpsServer({ key: ecCert.keyPem, cert: ecCert.certPem }, async (port) => {
        const pooledAgent = new InspectableKeepAliveAgent({
          keepAlive: true,
          maxSockets: 1,
          ca: ecCert.certPem,
        });
        try {
          const client = new HyperbrowserClient({
            apiKey: "test-key",
            baseUrl: `https://127.0.0.1:${port}`,
            agent: pooledAgent,
          });
          for (let i = 0; i < 20; i += 1) {
            await client.team.getCreditInfo();
          }
          await new Promise((r) => setTimeout(r, 20));
          expect(capturedSocket).toBeDefined();
          expect(capturedSocket!.listenerCount("session")).toBeLessThanOrEqual(1);
          expect(warnings.filter((w) => w.name === "MaxListenersExceededWarning")).toHaveLength(0);
        } finally {
          pooledAgent.destroy();
        }
      });
    } finally {
      process.off("warning", onWarning);
    }
  });

  test("TLS 1.2 session resumption rejects external/unverified P-521 sessions under default policy and enforces recorded group on SDK-validated sessions", async () => {
    let serverPlaintextBytes = 0;
    let serverRequests = 0;

    const tls12Server = https.createServer(
      {
        key: ecCert.keyPem,
        cert: ecCert.certPem,
        minVersion: "TLSv1.2",
        maxVersion: "TLSv1.2",
        // Include prime256v1 (for ECDSA cert), X25519, and P-521 (secp521r1) so external client can negotiate P-521
        ecdhCurve: "P-521:P-256:X25519",
      },
      (_req, res) => {
        serverRequests += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ usage: 2, remaining: 98, limit: 100 }));
      }
    );
    tls12Server.on("secureConnection", (tlsSock) => {
      tlsSock.on("data", (chunk: Buffer) => {
        serverPlaintextBytes += chunk.length;
      });
    });

    await new Promise<void>((resolve, reject) => {
      tls12Server.once("error", reject);
      tls12Server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = tls12Server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      // 1. Negotiate a TLS 1.2 session on P-521 OUTSIDE the SDK (with keepAlive: true so singleUse is false)
      const externalP521Session = await new Promise<Buffer>((resolve, reject) => {
        const connectOpts = {
          host: "127.0.0.1",
          port,
          keepAlive: true,
          minVersion: "TLSv1.2",
          maxVersion: "TLSv1.2",
          ecdhCurve: "P-521:P-256",
          ca: ecCert.certPem,
          servername: "localhost",
        } as tls.ConnectionOptions;
        const sock = tls.connect(connectOpts, () => {
          expect(sock.getProtocol()).toBe("TLSv1.2");
          expect(sock.getEphemeralKeyInfo()).toMatchObject({ name: "secp521r1" });
          const sess = sock.getSession();
          sock.end();
          if (!sess) {
            reject(new Error("Expected TLS 1.2 session buffer"));
            return;
          }
          resolve(sess);
        });
        sock.on("error", reject);
      });

      const bytesBeforeExternalResume = serverPlaintextBytes;
      const reqsBeforeExternalResume = serverRequests;
      let externalResumeWasReused = false;

      // Custom agent that resumes the external P-521 session under the default {"v1.2":"*","v1.3":"*"} policy
      class ExternalSessionResumeAgent extends https.Agent {
        createConnection(options: tls.ConnectionOptions): net.Socket {
          const resumeOpts = {
            ...options,
            keepAlive: true,
            servername: "localhost",
            session: externalP521Session,
            secureContext: tls.createSecureContext({
              minVersion: "TLSv1.2",
              maxVersion: "TLSv1.2",
              ca: ecCert.certPem,
            }),
          } as tls.ConnectionOptions;
          const sock = tls.connect(resumeOpts);
          sock.prependOnceListener("secureConnect", () => {
            externalResumeWasReused = sock.isSessionReused();
          });
          return sock;
        }
      }
      const externalResumeAgent = new ExternalSessionResumeAgent({ keepAlive: false });
      try {
        const defaultPolicyClient = new HyperbrowserClient({
          apiKey: "hb_secret_never_on_p521_resume",
          baseUrl: `https://127.0.0.1:${port}`,
          agent: externalResumeAgent,
        });
        await expect(defaultPolicyClient.team.getCreditInfo()).rejects.toThrow(
          /could not verify negotiated key-exchange group for resumed TLS session/i
        );
        await new Promise((r) => setTimeout(r, 25));
        expect(externalResumeWasReused).toBe(true);
        expect(serverRequests).toBe(reqsBeforeExternalResume);
        expect(serverPlaintextBytes).toBe(bytesBeforeExternalResume);
      } finally {
        externalResumeAgent.destroy();
      }

      // 2. Negotiate a compliant P-256 TLS 1.2 session INSIDE the SDK via a session-caching custom agent:
      //    - Resumption succeeds under compatible policy ({"v1.2": "*", "v1.3": "*"} or {"v1.2": ["P-256"]})
      //    - Resumption fails closed with 0 HTTP bytes if reused by a stricter client pinning {"v1.2": ["X25519"]}!
      let observedResumedHandshake = false;
      class SharedSessionCacheAgent extends https.Agent {
        getName(): string {
          return "shared-tls12-session-key";
        }
      }
      const sdkSessionCachingAgent = new SharedSessionCacheAgent({
        keepAlive: false,
        maxCachedSessions: 10,
        secureContext: tls.createSecureContext({
          minVersion: "TLSv1.2",
          maxVersion: "TLSv1.2",
          ecdhCurve: "P-256",
          ca: ecCert.certPem,
        }),
      });
      try {
        const compatibleClient = new HyperbrowserClient({
          apiKey: "test-key",
          baseUrl: `https://127.0.0.1:${port}`,
          tlsPolicy: { "v1.2": ["P-256"] },
          agent: sdkSessionCachingAgent,
          onTlsHandshake: (event) => {
            if (event.session_reused) {
              observedResumedHandshake = true;
            }
          },
        });

        // Request 1: full P-256 TLS 1.2 handshake (records session -> P-256)
        await expect(compatibleClient.team.getCreditInfo()).resolves.toMatchObject({ usage: 2 });
        // Request 2: resumed P-256 TLS 1.2 handshake (looks up recorded P-256 group -> allowed!)
        await expect(compatibleClient.team.getCreditInfo()).resolves.toMatchObject({ usage: 2 });
        expect(observedResumedHandshake).toBe(true);

        const bytesBeforeStrictMismatch = serverPlaintextBytes;
        const reqsBeforeStrictMismatch = serverRequests;

        // Request 3: stricter client pinning {"v1.2": ["X25519"]} tries to reuse that cached P-256 session -> fails closed!
        const x25519OnlyTls12Client = new HyperbrowserClient({
          apiKey: "hb_secret_never_sent",
          baseUrl: `https://127.0.0.1:${port}`,
          tlsPolicy: { "v1.2": ["X25519"] },
          agent: sdkSessionCachingAgent,
        });
        await expect(x25519OnlyTls12Client.team.getCreditInfo()).rejects.toThrow(
          /negotiated key-exchange group "P-256"/i
        );
        await new Promise((r) => setTimeout(r, 25));
        expect(serverRequests).toBe(reqsBeforeStrictMismatch);
        expect(serverPlaintextBytes).toBe(bytesBeforeStrictMismatch);
      } finally {
        sdkSessionCachingAgent.destroy();
      }
    } finally {
      tls12Server.closeAllConnections?.();
      await new Promise<void>((resolve) => tls12Server.close(() => resolve()));
    }
  });
});
