import { afterEach, expect, expectTypeOf, test, vi } from "vitest";
import { Response } from "node-fetch";

const fetchMock = vi.fn();
vi.mock("node-fetch", async () => {
  const actual = await vi.importActual<typeof import("node-fetch")>("node-fetch");
  return { ...actual, default: (...args: unknown[]) => fetchMock(...args) };
});

import { HyperbrowserClient as Hyperbrowser } from "../../src/client";
import type { Session, SessionEventLogType } from "../../src/types";

const client = () => new Hyperbrowser({ apiKey: "test-key", baseUrl: "https://example.test" });
const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => fetchMock.mockReset());

test("session creation sends name, tags and startUrl as given", async () => {
  fetchMock.mockImplementation(() => Promise.resolve(respond({ id: "session" })));
  const params = {
    name: "checkout-bot",
    tags: { my_key: "a", MyKey: "b", "team/env": "" },
    startUrl: "https://example.com/start?a=1",
  };
  await client().sessions.create(params);
  expect(JSON.parse(fetchMock.mock.lastCall![1].body)).toEqual(params);
});

test("a name in use reports its code", async () => {
  fetchMock.mockResolvedValue(
    respond({ message: "in use", code: "SESSION_NAME_IN_USE", sessionId: "other" }, 409)
  );
  await expect(client().sessions.create({ name: "taken" })).rejects.toMatchObject({
    statusCode: 409,
    code: "SESSION_NAME_IN_USE",
    details: { sessionId: "other" },
  });
});

test("the session list filters by name and repeats tag", async () => {
  fetchMock.mockImplementation(() => Promise.resolve(respond({ sessions: [] })));
  const sdk = client();
  await sdk.sessions.list({ name: "checkout-bot", tag: ["env:prod", "url:a:b"] });
  const url = new URL(fetchMock.mock.lastCall![0]);
  expect(url.searchParams.get("name")).toBe("checkout-bot");
  expect(url.searchParams.getAll("tag")).toEqual(["env:prod", "url:a:b"]);

  await sdk.sessions.list({ tag: "env" });
  expect(new URL(fetchMock.mock.lastCall![0]).search).toBe("?tag=env");
});

test("updateTags replaces the tags of a session by name or ID", async () => {
  fetchMock.mockImplementation(() => Promise.resolve(respond({ id: "session", tags: {} })));
  const session = await client().sessions.updateTags("checkout-bot", { my_key: "a" });
  expect(session.tags).toEqual({});
  const [url, init] = fetchMock.mock.lastCall!;
  expect(url).toBe("https://example.test/api/session/checkout-bot/tags");
  expect(init.method).toBe("PUT");
  expect(JSON.parse(init.body)).toEqual({ tags: { my_key: "a" } });
});

test("sessions carry their labels", () => {
  expectTypeOf<Session["name"]>().toEqualTypeOf<string | null | undefined>();
  expectTypeOf<"start_url_failed">().toExtend<SessionEventLogType>();
});
