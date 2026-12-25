import { afterEach, expect, expectTypeOf, test, vi } from "vitest";
import { Response } from "node-fetch";

const fetchMock = vi.fn();
vi.mock("node-fetch", async () => {
  const actual = await vi.importActual<typeof import("node-fetch")>("node-fetch");
  return { ...actual, default: (...args: unknown[]) => fetchMock(...args) };
});
vi.mock("../../src/retry", async () => {
  const actual = await vi.importActual<typeof import("../../src/retry")>("../../src/retry");
  return { ...actual, retryDelay: vi.fn().mockResolvedValue(undefined) };
});

import { HyperbrowserClient as Hyperbrowser } from "../../src/client";
import { PlaywrightExecuteTool } from "../../src/tools";

const client = (timeout = 1000) =>
  new Hyperbrowser({ apiKey: "test-key", baseUrl: "https://example.test", timeout });
const answer = (body: unknown, status = 200) =>
  fetchMock.mockImplementation(async () => new Response(JSON.stringify(body), { status }));
const sent = () => {
  const [url, init] = fetchMock.mock.lastCall!;
  return {
    route: `${init.method ?? "GET"} ${new URL(url).pathname}`,
    body: init.body && JSON.parse(init.body),
    timeout: init.timeout,
  };
};

afterEach(() => fetchMock.mockReset());

test("runs Playwright code and types its result", async () => {
  const response = {
    success: true,
    result: { snake_key: 1 },
    executor: "a",
    tab: { targetId: "t" },
  };
  answer(response);
  const result = await client().sessions.playwright.execute<{ snake_key: number }>("s/1", {
    code: "return 1",
    executor: "a",
    timeoutSeconds: 120,
  });
  expect(result).toEqual(response);
  expectTypeOf(result.result).toEqualTypeOf<{ snake_key: number } | undefined>();
  expect(sent()).toEqual({
    route: "POST /api/session/s%2F1/playwright/execute",
    body: { code: "return 1", executor: "a", timeoutSeconds: 120 },
    timeout: 155_000,
  });
});

test("code that throws resolves, in both", async () => {
  answer({ success: false, error: { name: "Error", message: "no" } });
  const { playwright, repl } = client().sessions;
  expect((await playwright.execute("s", { code: "throw 1" })).success).toBe(false);
  expect(sent().timeout).toBe(95_000);
  expect((await repl.execute("s", { code: "throw 1", reset: true })).error?.message).toBe("no");
  expect(sent()).toMatchObject({
    route: "POST /api/session/s/repl",
    body: { code: "throw 1", reset: true },
  });
  await client(200_000).sessions.repl.reset("s");
  expect(sent()).toMatchObject({ body: { reset: true }, timeout: 200_000 });
});

test("code is never sent twice", async () => {
  const { playwright, repl } = client().sessions;
  answer({ message: "lost", code: "outcome_unknown", retryable: false }, 502);
  await expect(playwright.execute("s", { code: "1" })).rejects.toMatchObject({
    code: "outcome_unknown",
    retryable: false,
  });
  answer({ message: "busy" }, 503);
  await expect(repl.execute("s", { code: "1" })).rejects.toThrow("busy");
  fetchMock.mockRejectedValue(Object.assign(new Error("reset"), { code: "ECONNRESET" }));
  await expect(repl.reset("s")).rejects.toThrow();
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

test("lists and deletes executors", async () => {
  const { playwright } = client().sessions;
  answer({ executors: [{ name: "default", state: "idle" }], playwrightVersion: "1.63.0" });
  expect((await playwright.listExecutors("s")).executors[0].name).toBe("default");
  expect(sent().route).toBe("GET /api/session/s/playwright/executors");
  fetchMock.mockResolvedValue(new Response(undefined, { status: 204 }));
  expect(await playwright.deleteExecutor("s", "a")).toBeUndefined();
  expect(sent().route).toBe("DELETE /api/session/s/playwright/executors/a");
});

test("wrong arguments are refused before a request", async () => {
  const { playwright, repl } = client().sessions;
  await expect(playwright.execute("s", { code: "" })).rejects.toThrow(TypeError);
  await expect(repl.execute("s", { code: undefined as never })).rejects.toThrow(TypeError);
  for (const timeoutSeconds of [0, 121, 1.5]) {
    await expect(playwright.execute("s", { code: "1", timeoutSeconds })).rejects.toThrow(
      RangeError
    );
  }
  await expect(playwright.execute("s", { code: "1", executor: "a/b" })).rejects.toThrow(TypeError);
  await expect(playwright.deleteExecutor("s", "../x")).rejects.toThrow(TypeError);
  expect(fetchMock).not.toHaveBeenCalled();
});

test("the tool returns results and errors as text for the model", async () => {
  const run = async (params: unknown) =>
    JSON.parse(await PlaywrightExecuteTool.runnable(client(), "s", params as never));
  answer({ success: true, result: 1 });
  expect(await run({ code: "return 1", timeout_seconds: null })).toEqual({
    success: true,
    result: 1,
  });
  expect(sent().body).toEqual({ code: "return 1" });
  await run({ code: "1", timeout_seconds: 5 });
  expect(sent().body).toEqual({ code: "1", timeoutSeconds: 5 });
  answer({ message: "lost", code: "outcome_unknown", retryable: false }, 502);
  expect((await run({ code: "1" })).error).toMatchObject({
    code: "outcome_unknown",
    retryable: false,
  });
  expect((await run({ code: 1 })).error.code).toBe("invalid_request");
  expect((await run({ code: "1", timeout_seconds: 500 })).error.code).toBe("invalid_request");
  const { openaiToolDefinition, anthropicToolDefinition } = PlaywrightExecuteTool;
  expect(openaiToolDefinition.function.name).toBe(anthropicToolDefinition.name);
  expect(openaiToolDefinition.function.parameters).toBe(anthropicToolDefinition.input_schema);
});
