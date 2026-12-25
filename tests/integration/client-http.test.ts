import http, { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, test } from "vitest";
import { HyperbrowserClient } from "../../src/client";
import { BROWSER_USE_SCHEMA } from "../../src/tools/schema";
import type { BrowserUseLlm, MetaComputerUseLlm } from "../../src/types";

type RecordedRequest = {
  method?: string;
  url?: string;
  apiKey?: string;
  contentType?: string;
  body?: unknown;
};

type TestServer = {
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
};

const readJsonBody = async (request: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  if (chunks.length === 0) {
    return undefined;
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
};

const sendJson = (response: ServerResponse, statusCode: number, payload: unknown): void => {
  const encoded = Buffer.from(JSON.stringify(payload));
  response.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": encoded.length,
  });
  response.end(encoded);
};

const startServer = async (
  metaModel: MetaComputerUseLlm = "muse-spark-1.3"
): Promise<TestServer> => {
  const requests: RecordedRequest[] = [];
  const server = http.createServer(async (request, response) => {
    const body = await readJsonBody(request);
    requests.push({
      method: request.method,
      url: request.url,
      apiKey: request.headers["x-api-key"]?.toString(),
      contentType: request.headers["content-type"]?.toString(),
      body,
    });

    if (request.method === "POST" && request.url === "/api/scrape") {
      sendJson(response, 200, { jobId: "job_123" });
      return;
    }

    if (request.method === "POST" && request.url === "/api/task/cua") {
      sendJson(response, 200, { jobId: "cua_job_123", liveUrl: null });
      return;
    }

    if (request.method === "POST" && request.url === "/api/task/hyper-agent") {
      sendJson(response, 200, { jobId: "hyper_agent_job_123", liveUrl: null });
      return;
    }

    if (request.method === "POST" && request.url === "/api/task/browser-use") {
      sendJson(response, 200, { jobId: "browser_use_job_123", liveUrl: null });
      return;
    }

    if (request.method === "POST" && request.url === "/api/task/claude-computer-use") {
      sendJson(response, 200, { jobId: "claude_job_123", liveUrl: null });
      return;
    }

    if (request.method === "POST" && request.url === "/api/task/gemini-computer-use") {
      sendJson(response, 200, { jobId: "gemini_job_123", liveUrl: null });
      return;
    }

    if (request.method === "POST" && request.url === "/api/task/meta-computer-use") {
      sendJson(response, 200, { jobId: "meta_job_123", liveUrl: null });
      return;
    }

    if (
      request.method === "GET" &&
      request.url === "/api/task/meta-computer-use/meta_job_123/status"
    ) {
      sendJson(response, 200, { status: "completed" });
      return;
    }

    if (request.method === "GET" && request.url === "/api/task/meta-computer-use/meta_job_123") {
      sendJson(response, 200, {
        jobId: "meta_job_123",
        status: "completed",
        data: {
          steps: [
            {
              created_at: 1788743504,
              completed_at: 1788743511,
              output_text: "Second sentence in the Ecology section.",
              error: null,
              incomplete_details: null,
              model: metaModel,
              output: [
                {
                  type: "function_call",
                  name: "computer.computer",
                  arguments: '{"actions":[{"action":"type","text":"google.com\\n"}]}',
                  status: "completed",
                },
              ],
              reasoning: { effort: "medium", summary: "concise" },
              status: "completed",
            },
          ],
          finalResult: "done",
        },
        error: null,
        liveUrl: null,
      });
      return;
    }

    if (
      request.method === "PUT" &&
      request.url === "/api/task/meta-computer-use/meta_job_123/stop"
    ) {
      sendJson(response, 200, { success: true });
      return;
    }

    if (request.method === "POST" && request.url === "/api/task/jev") {
      sendJson(response, 200, { jobId: "jev_job_123", liveUrl: null });
      return;
    }

    if (request.method === "GET" && request.url === "/api/task/jev/jev_job_123/status") {
      sendJson(response, 200, { status: "completed" });
      return;
    }

    if (request.method === "GET" && request.url === "/api/task/jev/jev_job_123") {
      sendJson(response, 200, {
        jobId: "jev_job_123",
        status: "completed",
        data: {
          steps: [
            {
              step: 1,
              action: { kind: "click", target: "submit" },
              url: "https://example.com",
              title: "Example",
              targetDescription: "Submit button",
              outcome: "dispatched",
              pageChanged: true,
            },
          ],
          finalResult: "Found the order",
        },
        error: null,
        liveUrl: null,
      });
      return;
    }

    if (request.method === "PUT" && request.url === "/api/task/jev/jev_job_123/stop") {
      sendJson(response, 200, { success: true });
      return;
    }

    if (request.method === "POST" && request.url === "/api/session") {
      sendJson(response, 200, {
        id: "52dd29fb-75a2-43f9-9831-8ff377fedb0a",
        teamId: "team_123",
        status: "active",
        createdAt: "2026-06-16T00:00:00.000Z",
        updatedAt: "2026-06-16T00:00:00.000Z",
        sessionUrl: "https://session.example.com",
        launchState: null,
        creditsUsed: null,
        creditBreakdown: {
          creditsUsed: null,
          browserTimeCreditsUsed: null,
          proxyDataCreditsUsed: null,
        },
        wsEndpoint: "wss://session.example.com/devtools/browser",
        liveUrl: "https://live.example.com",
        token: "session-token",
      });
      return;
    }

    if (request.method === "GET" && request.url === "/api/scrape/job_123/status") {
      sendJson(response, 200, { status: "completed" });
      return;
    }

    if (
      request.method === "POST" &&
      request.url === "/api/session/52dd29fb-75a2-43f9-9831-8ff377fedb0a/snapshot"
    ) {
      sendJson(response, 200, {
        snapshotName: "browser-session-11111111-1111-4111-8111-111111111111",
        snapshotId: "11111111-1111-4111-8111-111111111111",
        namespace: "team_team_123",
        status: "created",
        uploaded: false,
        ready: false,
        imageName: "browser-base",
        imageId: "22222222-2222-4222-8222-222222222222",
        imageNamespace: "default",
      });
      return;
    }

    if (
      request.method === "POST" &&
      request.url === "/api/session/52dd29fb-75a2-43f9-9831-8ff377fedb0a/captcha/evaluate"
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      sendJson(response, 200, {
        success: true,
        captcha: "recaptcha-visual",
        iterationsRequested: 5,
        iterationsRun: 1,
        solved: true,
        solvedCaptchas: ["recaptcha-visual"],
        pages: [
          {
            url: "https://example.com",
            targetId: "target_123",
            iterationsRun: 1,
            solved: true,
            solvedCaptchas: ["recaptcha-visual"],
            checkedCaptchas: ["recaptcha-visual"],
            captchaSolvedCounts: { "recaptcha-visual": 1 },
            lastSolveTime: { "recaptcha-visual": 123 },
          },
        ],
      });
      return;
    }

    if (
      request.method === "PUT" &&
      request.url === "/api/session/52dd29fb-75a2-43f9-9831-8ff377fedb0a/update"
    ) {
      const updateBody = body as { type?: string; params?: { enabled?: boolean } };
      if (updateBody.type === "solveCaptchas") {
        sendJson(response, 200, {
          success: true,
          solveCaptchas: Boolean(updateBody.params?.enabled),
        });
        return;
      }
    }

    sendJson(response, 404, { message: `unexpected route ${request.method} ${request.url}` });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("test server did not bind to a TCP port");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
};

const servers: TestServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe("client HTTP integration", () => {
  test("scrape requests use the configured API endpoint and parse responses", async () => {
    const server = await startServer();
    servers.push(server);
    const client = new HyperbrowserClient({
      apiKey: "test-api-key",
      baseUrl: server.baseUrl,
    });

    const started = await client.scrape.start({
      url: "https://example.com",
      scrapeOptions: {
        formats: ["markdown"],
      },
    });
    const status = await client.scrape.getStatus(started.jobId);

    expect(started).toEqual({ jobId: "job_123" });
    expect(status).toEqual({ status: "completed" });
    expect(server.requests).toEqual([
      {
        method: "POST",
        url: "/api/scrape",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: {
          url: "https://example.com",
          scrapeOptions: {
            formats: ["markdown"],
          },
        },
      },
      {
        method: "GET",
        url: "/api/scrape/job_123/status",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: undefined,
      },
    ]);
  });

  test("OpenAI CUA forwards a custom provider base URL", async () => {
    const server = await startServer();
    servers.push(server);
    const client = new HyperbrowserClient({
      apiKey: "test-api-key",
      baseUrl: server.baseUrl,
    });

    const started = await client.agents.cua.start({
      task: "Complete the task",
      llm: "gpt-5.4-mini",
      reasoningEffort: "high",
      useCustomApiKeys: true,
      apiKeys: { openai: "openai-key" },
      baseUrls: { openai: "https://example.openai.azure.com/openai/v1/" },
    });

    expect(started).toEqual({ jobId: "cua_job_123", liveUrl: null });
    expect(server.requests).toEqual([
      {
        method: "POST",
        url: "/api/task/cua",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: {
          task: "Complete the task",
          llm: "gpt-5.4-mini",
          reasoningEffort: "high",
          useCustomApiKeys: true,
          apiKeys: { openai: "openai-key" },
          baseUrls: { openai: "https://example.openai.azure.com/openai/v1/" },
        },
      },
    ]);
  });

  test("Claude Computer Use forwards reasoning effort on start", async () => {
    const server = await startServer();
    servers.push(server);
    const client = new HyperbrowserClient({
      apiKey: "test-api-key",
      baseUrl: server.baseUrl,
    });

    const started = await client.agents.claudeComputerUse.start({
      task: "Complete the task",
      llm: "claude-opus-5-6",
      reasoningEffort: "xhigh",
    });
    await client.agents.claudeComputerUse.start({
      task: "Complete the task",
      llm: "claude-sonnet-5-6",
      reasoningEffort: "max",
    });
    await client.agents.claudeComputerUse.start({
      task: "Complete the task",
      llm: "claude-opus-5-5",
      reasoningEffort: "xhigh",
    });
    await client.agents.claudeComputerUse.start({
      task: "Complete the task",
      llm: "claude-sonnet-5-5",
      reasoningEffort: "max",
    });
    await client.agents.claudeComputerUse.start({
      task: "Complete the task",
      llm: "claude-fable-5-2",
      reasoningEffort: "max",
    });

    expect(started).toEqual({ jobId: "claude_job_123", liveUrl: null });
    expect(server.requests.map((request) => request.body)).toEqual([
      {
        task: "Complete the task",
        llm: "claude-opus-5-6",
        reasoningEffort: "xhigh",
      },
      {
        task: "Complete the task",
        llm: "claude-sonnet-5-6",
        reasoningEffort: "max",
      },
      {
        task: "Complete the task",
        llm: "claude-opus-5-5",
        reasoningEffort: "xhigh",
      },
      {
        task: "Complete the task",
        llm: "claude-sonnet-5-5",
        reasoningEffort: "max",
      },
      {
        task: "Complete the task",
        llm: "claude-fable-5-2",
        reasoningEffort: "max",
      },
    ]);
  });

  test("Gemini Computer Use forwards the selected model and reasoning effort on start", async () => {
    const server = await startServer();
    servers.push(server);
    const client = new HyperbrowserClient({
      apiKey: "test-api-key",
      baseUrl: server.baseUrl,
    });

    const started = await client.agents.geminiComputerUse.start({
      task: "Complete the task",
      llm: "gemini-4-argon",
      reasoningEffort: "high",
      useCustomApiKeys: true,
      apiKeys: { google: "google-key" },
    });
    await client.agents.geminiComputerUse.start({
      task: "Complete the task",
      llm: "gemini-4-carbon",
      reasoningEffort: "low",
    });
    await client.agents.geminiComputerUse.start({
      task: "Complete the task",
      llm: "gemini-4-hydrogen",
      reasoningEffort: "xhigh",
    });
    await client.agents.geminiComputerUse.start({
      task: "Complete the task",
      llm: "gemini-helium",
      reasoningEffort: "xhigh",
    });
    await client.agents.geminiComputerUse.start({
      task: "Complete the task",
      llm: "gemini-4-neon",
      reasoningEffort: "xhigh",
    });
    await client.agents.geminiComputerUse.start({
      task: "Complete the task",
      llm: "gemini-3.6-flash",
      reasoningEffort: "minimal",
    });
    await client.agents.geminiComputerUse.start({
      task: "Complete the task",
      llm: "gemini-4-argon",
    });

    expect(started).toEqual({ jobId: "gemini_job_123", liveUrl: null });
    expect(server.requests).toEqual([
      {
        method: "POST",
        url: "/api/task/gemini-computer-use",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: {
          task: "Complete the task",
          llm: "gemini-4-argon",
          reasoningEffort: "high",
          useCustomApiKeys: true,
          apiKeys: { google: "google-key" },
        },
      },
      {
        method: "POST",
        url: "/api/task/gemini-computer-use",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: {
          task: "Complete the task",
          llm: "gemini-4-carbon",
          reasoningEffort: "low",
        },
      },
      {
        method: "POST",
        url: "/api/task/gemini-computer-use",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: {
          task: "Complete the task",
          llm: "gemini-4-hydrogen",
          reasoningEffort: "xhigh",
        },
      },
      {
        method: "POST",
        url: "/api/task/gemini-computer-use",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: {
          task: "Complete the task",
          llm: "gemini-helium",
          reasoningEffort: "xhigh",
        },
      },
      {
        method: "POST",
        url: "/api/task/gemini-computer-use",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: {
          task: "Complete the task",
          llm: "gemini-4-neon",
          reasoningEffort: "xhigh",
        },
      },
      {
        method: "POST",
        url: "/api/task/gemini-computer-use",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: {
          task: "Complete the task",
          llm: "gemini-3.6-flash",
          reasoningEffort: "minimal",
        },
      },
      {
        method: "POST",
        url: "/api/task/gemini-computer-use",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: {
          task: "Complete the task",
          llm: "gemini-4-argon",
        },
      },
    ]);
  });

  test.each(["muse-spark-1.3", "muse-wonder-1.0", "muse-ember-1.1"] as const)(
    "Meta Computer Use starts, polls, reads, and stops a %s task",
    async (llm) => {
      const server = await startServer(llm);
      servers.push(server);
      const client = new HyperbrowserClient({
        apiKey: "test-api-key",
        baseUrl: server.baseUrl,
      });

      const started = await client.agents.metaComputerUse.start({
        task: "Complete the task",
        llm,
        reasoningEffort: "max",
        useCustomApiKeys: true,
        apiKeys: { meta: "meta-key" },
      });
      const status = await client.agents.metaComputerUse.getStatus(started.jobId);
      const result = await client.agents.metaComputerUse.get(started.jobId);
      const stopped = await client.agents.metaComputerUse.stop(started.jobId);

      expect(started).toEqual({ jobId: "meta_job_123", liveUrl: null });
      expect(status).toEqual({ status: "completed" });
      expect(result.data?.finalResult).toBe("done");
      expect(result.data?.steps[0]).toMatchObject({
        created_at: 1788743504,
        completed_at: 1788743511,
        model: llm,
        reasoning: { effort: "medium", summary: "concise" },
      });
      expect(result.data?.steps[0].output?.[0]).toMatchObject({
        type: "function_call",
        name: "computer.computer",
      });
      expect(stopped).toEqual({ success: true });
      expect(server.requests).toEqual([
        {
          method: "POST",
          url: "/api/task/meta-computer-use",
          apiKey: "test-api-key",
          contentType: "application/json",
          body: {
            task: "Complete the task",
            llm,
            reasoningEffort: "max",
            useCustomApiKeys: true,
            apiKeys: { meta: "meta-key" },
          },
        },
        {
          method: "GET",
          url: "/api/task/meta-computer-use/meta_job_123/status",
          apiKey: "test-api-key",
          contentType: "application/json",
          body: undefined,
        },
        {
          method: "GET",
          url: "/api/task/meta-computer-use/meta_job_123",
          apiKey: "test-api-key",
          contentType: "application/json",
          body: undefined,
        },
        {
          method: "PUT",
          url: "/api/task/meta-computer-use/meta_job_123/stop",
          apiKey: "test-api-key",
          contentType: "application/json",
          body: undefined,
        },
      ]);
    }
  );

  test("Jev Computer Use starts, polls, reads, and stops a task", async () => {
    const server = await startServer();
    servers.push(server);
    const client = new HyperbrowserClient({
      apiKey: "test-api-key",
      baseUrl: server.baseUrl,
    });

    const started = await client.agents.jevComputerUse.start({
      task: "Find the order",
      llm: "jev-1.13.0",
      textLlm: "gemini-3.5-flash-lite",
      useCustomApiKeys: true,
      apiKeys: { jev: "jev-key", google: "google-key" },
    });
    const status = await client.agents.jevComputerUse.getStatus(started.jobId);
    const result = await client.agents.jevComputerUse.get(started.jobId);
    const stopped = await client.agents.jevComputerUse.stop(started.jobId);

    expect(started).toEqual({ jobId: "jev_job_123", liveUrl: null });
    expect(status).toEqual({ status: "completed" });
    expect(result.data?.finalResult).toBe("Found the order");
    expect(result.data?.steps[0]).toMatchObject({
      step: 1,
      action: { kind: "click", target: "submit" },
      url: "https://example.com",
    });
    expect(stopped).toEqual({ success: true });
    expect(server.requests).toEqual([
      {
        method: "POST",
        url: "/api/task/jev",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: {
          task: "Find the order",
          llm: "jev-1.13.0",
          textLlm: "gemini-3.5-flash-lite",
          useCustomApiKeys: true,
          apiKeys: { jev: "jev-key", google: "google-key" },
        },
      },
      {
        method: "GET",
        url: "/api/task/jev/jev_job_123/status",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: undefined,
      },
      {
        method: "GET",
        url: "/api/task/jev/jev_job_123",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: undefined,
      },
      {
        method: "PUT",
        url: "/api/task/jev/jev_job_123/stop",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: undefined,
      },
    ]);
  });

  test("OpenAI CUA accepts GPT-6.1 Sol, GPT-6.1 Terra, GPT-6 Sol, and Luna models", async () => {
    const server = await startServer();
    servers.push(server);
    const client = new HyperbrowserClient({
      apiKey: "test-api-key",
      baseUrl: server.baseUrl,
    });

    await client.agents.cua.start({
      task: "Complete the task",
      llm: "gpt-6.1-sol",
      reasoningEffort: "max",
    });
    await client.agents.cua.start({
      task: "Complete the task",
      llm: "gpt-6.1-terra",
      reasoningEffort: "none",
    });
    await client.agents.cua.start({
      task: "Complete the task",
      llm: "gpt-6-sol",
      reasoningEffort: "max",
    });
    await client.agents.cua.start({
      task: "Complete the task",
      llm: "gpt-6-luna",
      reasoningEffort: "none",
    });

    expect(server.requests.map((request) => request.body)).toEqual([
      {
        task: "Complete the task",
        llm: "gpt-6.1-sol",
        reasoningEffort: "max",
      },
      {
        task: "Complete the task",
        llm: "gpt-6.1-terra",
        reasoningEffort: "none",
      },
      {
        task: "Complete the task",
        llm: "gpt-6-sol",
        reasoningEffort: "max",
      },
      {
        task: "Complete the task",
        llm: "gpt-6-luna",
        reasoningEffort: "none",
      },
    ]);
  });

  test("HyperAgent accepts GPT-6.1 Terra", async () => {
    const server = await startServer();
    servers.push(server);
    const client = new HyperbrowserClient({
      apiKey: "test-api-key",
      baseUrl: server.baseUrl,
    });

    await client.agents.hyperAgent.start({
      task: "Complete the task",
      llm: "gpt-6.1-terra",
      version: "1.1.0",
    });

    expect(server.requests.map((request) => request.body)).toEqual([
      { task: "Complete the task", llm: "gpt-6.1-terra", version: "1.1.0" },
    ]);
  });

  test("Browser Use accepts GPT-6 and newer Gemini models", async () => {
    const server = await startServer();
    servers.push(server);
    const client = new HyperbrowserClient({
      apiKey: "test-api-key",
      baseUrl: server.baseUrl,
    });
    const models: BrowserUseLlm[] = [
      "gpt-6.2-sol",
      "gpt-6.1-terra",
      "gpt-6-luna",
      "gemini-2.5-pro",
      "gemini-3-flash-preview",
      "gemini-3.5-flash-lite",
    ];

    const { llm, plannerLlm, pageExtractionLlm } = BROWSER_USE_SCHEMA.properties;
    for (const property of [llm, plannerLlm, pageExtractionLlm]) {
      expect(property.enum).toEqual(expect.arrayContaining(models));
    }

    for (const llm of models) {
      await client.agents.browserUse.start({
        task: "Complete the task",
        llm,
        plannerLlm: llm,
        pageExtractionLlm: llm,
      });
    }

    expect(server.requests.map((request) => request.body)).toEqual(
      models.map((llm) => ({
        task: "Complete the task",
        llm,
        plannerLlm: llm,
        pageExtractionLlm: llm,
      }))
    );
  });

  test("session create can start from a snapshot", async () => {
    const server = await startServer();
    servers.push(server);
    const client = new HyperbrowserClient({
      apiKey: "test-api-key",
      baseUrl: server.baseUrl,
    });

    const session = await client.sessions.create({
      startFromSnapshot: {
        snapshotId: "11111111-1111-4111-8111-111111111111",
      },
      liveViewTtlSeconds: 300,
    });

    expect(session.id).toBe("52dd29fb-75a2-43f9-9831-8ff377fedb0a");
    expect(server.requests).toEqual([
      {
        method: "POST",
        url: "/api/session",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: {
          startFromSnapshot: {
            snapshotId: "11111111-1111-4111-8111-111111111111",
          },
          liveViewTtlSeconds: 300,
        },
      },
    ]);
  });

  test("session snapshot posts an empty body and parses the snapshot result", async () => {
    const server = await startServer();
    servers.push(server);
    const client = new HyperbrowserClient({
      apiKey: "test-api-key",
      baseUrl: server.baseUrl,
    });

    const snapshot = await client.sessions.createSnapshot("52dd29fb-75a2-43f9-9831-8ff377fedb0a");

    expect(snapshot).toEqual({
      snapshotName: "browser-session-11111111-1111-4111-8111-111111111111",
      snapshotId: "11111111-1111-4111-8111-111111111111",
      namespace: "team_team_123",
      status: "created",
      uploaded: false,
      ready: false,
      imageName: "browser-base",
      imageId: "22222222-2222-4222-8222-222222222222",
      imageNamespace: "default",
    });
    expect(server.requests).toEqual([
      {
        method: "POST",
        url: "/api/session/52dd29fb-75a2-43f9-9831-8ff377fedb0a/snapshot",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: {},
      },
    ]);
  });

  test("session captcha evaluation posts the requested captcha target and iterations", async () => {
    const server = await startServer();
    servers.push(server);
    const client = new HyperbrowserClient({
      apiKey: "test-api-key",
      baseUrl: server.baseUrl,
      timeout: 1,
    });

    const result = await client.sessions.evaluateCaptcha("52dd29fb-75a2-43f9-9831-8ff377fedb0a", {
      captcha: "recaptcha-visual",
      iterations: 5,
    });

    expect(result).toEqual({
      success: true,
      captcha: "recaptcha-visual",
      iterationsRequested: 5,
      iterationsRun: 1,
      solved: true,
      solvedCaptchas: ["recaptcha-visual"],
      pages: [
        {
          url: "https://example.com",
          targetId: "target_123",
          iterationsRun: 1,
          solved: true,
          solvedCaptchas: ["recaptcha-visual"],
          checkedCaptchas: ["recaptcha-visual"],
          captchaSolvedCounts: { "recaptcha-visual": 1 },
          lastSolveTime: { "recaptcha-visual": 123 },
        },
      ],
    });
    expect(server.requests).toEqual([
      {
        method: "POST",
        url: "/api/session/52dd29fb-75a2-43f9-9831-8ff377fedb0a/captcha/evaluate",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: {
          captcha: "recaptcha-visual",
          iterations: 5,
        },
      },
    ]);
  });

  test("session captcha solving update starts and stops automatic solving", async () => {
    const server = await startServer();
    servers.push(server);
    const client = new HyperbrowserClient({
      apiKey: "test-api-key",
      baseUrl: server.baseUrl,
    });

    const started = await client.sessions.startCaptchaSolving(
      "52dd29fb-75a2-43f9-9831-8ff377fedb0a",
      {
        solverType: "visual",
      }
    );
    const stopped = await client.sessions.stopCaptchaSolving(
      "52dd29fb-75a2-43f9-9831-8ff377fedb0a"
    );

    expect(started).toEqual({ success: true, solveCaptchas: true });
    expect(stopped).toEqual({ success: true, solveCaptchas: false });
    expect(server.requests).toEqual([
      {
        method: "PUT",
        url: "/api/session/52dd29fb-75a2-43f9-9831-8ff377fedb0a/update",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: {
          type: "solveCaptchas",
          params: {
            enabled: true,
            solverType: "visual",
          },
        },
      },
      {
        method: "PUT",
        url: "/api/session/52dd29fb-75a2-43f9-9831-8ff377fedb0a/update",
        apiKey: "test-api-key",
        contentType: "application/json",
        body: {
          type: "solveCaptchas",
          params: {
            enabled: false,
          },
        },
      },
    ]);
  });
});
