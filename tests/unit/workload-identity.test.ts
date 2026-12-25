import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { HyperbrowserClient as Hyperbrowser } from "../../src/client";

type Call = { url: string; key?: string; authorization?: string; body?: any };

let server: Server;
let baseUrl: string;
let calls: Call[];
let reply: { status: number; body: unknown } | undefined;
let apiStatus: number;

beforeEach(async () => {
  calls = [];
  reply = undefined;
  apiStatus = 200;
  server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    calls.push({
      url: req.url!,
      key: req.headers["x-api-key"] as string | undefined,
      authorization: req.headers.authorization,
      body: text ? JSON.parse(text) : undefined,
    });
    const exchanges = calls.filter(({ url }) => url.endsWith("/token")).length;
    const { status, body } =
      (req.url === "/api/workload-identity/token" && reply) ||
      (req.url!.startsWith("/github")
        ? { status: 200, body: { value: "github-token" } }
        : req.url === "/api/workload-identity/token"
          ? { status: 200, body: { accessToken: `hbwl_${exchanges}`, expiresIn: 300 } }
          : { status: apiStatus, body: {} });
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const name of [
    "HYPERBROWSER_API_KEY",
    "HYPERBROWSER_WORKLOAD_IDENTITY_RULE_ID",
    "HYPERBROWSER_IDENTITY_TOKEN_FILE",
    "ACTIONS_ID_TOKEN_REQUEST_URL",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  ]) {
    vi.stubEnv(name, "");
  }
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await new Promise((resolve) => server.close(resolve));
});

const exchangesIn = (all: Call[]) => all.filter(({ url }) => url.endsWith("/token"));

describe("workload identity", () => {
  test("exchanges once for concurrent requests and refreshes before expiry", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const client = new Hyperbrowser({
      baseUrl,
      workloadIdentityRuleId: "rule-1",
      getIdentityToken: async () => "my-token",
    });
    await Promise.all([client.team.getCreditInfo(), client.sessions.get("s")]);
    expect(exchangesIn(calls)).toEqual([
      expect.objectContaining({
        key: undefined,
        body: { ruleId: "rule-1", identityToken: "my-token" },
      }),
    ]);
    expect(calls.slice(1).map(({ key }) => key)).toEqual(["hbwl_1", "hbwl_1"]);

    vi.setSystemTime(Date.now() + 239_000);
    await client.team.getCreditInfo();
    expect(calls.at(-1)?.key).toBe("hbwl_1");
    vi.setSystemTime(Date.now() + 2_000);
    await client.team.getCreditInfo();
    expect(calls.at(-1)?.key).toBe("hbwl_2");
  });

  test("uses GitHub's token when only the rule is set", async () => {
    vi.stubEnv("HYPERBROWSER_WORKLOAD_IDENTITY_RULE_ID", "rule-env");
    vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_URL", `${baseUrl}/github?v=1`);
    vi.stubEnv("ACTIONS_ID_TOKEN_REQUEST_TOKEN", "request-token");
    await new Hyperbrowser({ baseUrl }).team.getCreditInfo();
    expect(calls[0]).toMatchObject({
      url: "/github?v=1&audience=https%3A%2F%2Fapi.hyperbrowser.ai",
      authorization: "Bearer request-token",
    });
    expect(calls[1].body).toEqual({ ruleId: "rule-env", identityToken: "github-token" });
  });

  test("reads the token file for each exchange", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hb-"));
    try {
      const file = join(dir, "token");
      await writeFile(file, "file-token\n");
      vi.stubEnv("HYPERBROWSER_IDENTITY_TOKEN_FILE", file);
      await new Hyperbrowser({ baseUrl, workloadIdentityRuleId: "r" }).team.getCreditInfo();
      expect(calls[0].body.identityToken).toBe("file-token");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  test("an API key wins, unless the rule was passed and the key wasn't", async () => {
    vi.stubEnv("HYPERBROWSER_WORKLOAD_IDENTITY_RULE_ID", "rule-env");
    vi.stubEnv("HYPERBROWSER_API_KEY", "env-key");
    await new Hyperbrowser({ baseUrl }).team.getCreditInfo();
    expect(calls.map(({ key }) => key)).toEqual(["env-key"]);
    await new Hyperbrowser({
      baseUrl,
      workloadIdentityRuleId: "r",
      getIdentityToken: () => "t",
    }).team.getCreditInfo();
    expect(calls.at(-1)?.key).toBe("hbwl_1");
  });

  test("reports why sign-in was refused, and tries again next time", async () => {
    const client = new Hyperbrowser({
      baseUrl,
      workloadIdentityRuleId: "r",
      getIdentityToken: () => "t",
    });
    reply = {
      status: 401,
      body: { error: "IDENTITY_TOKEN_REJECTED", message: "The ref claim does not match" },
    };
    await expect(client.team.getCreditInfo()).rejects.toMatchObject({
      message: expect.stringContaining("The ref claim does not match"),
      statusCode: 401,
      code: "IDENTITY_TOKEN_REJECTED",
      retryable: false,
    });
    expect(calls).toHaveLength(1);
    reply = undefined;
    await client.team.getCreditInfo();
    expect(calls.at(-1)?.key).toMatch(/^hbwl_/);
  });

  test("signs in again after the API rejects the access token", async () => {
    const client = new Hyperbrowser({
      baseUrl,
      workloadIdentityRuleId: "r",
      getIdentityToken: () => "t",
    });
    apiStatus = 401;
    await expect(client.team.getCreditInfo()).rejects.toMatchObject({ statusCode: 401 });
    apiStatus = 200;
    await client.team.getCreditInfo();
    expect(calls.at(-1)?.key).toBe("hbwl_2");
  });

  test("says how to provide an identity token when there is none", async () => {
    const client = new Hyperbrowser({ baseUrl, workloadIdentityRuleId: "r" });
    await expect(client.team.getCreditInfo()).rejects.toThrow(/id-token: write/);
  });
});
