import { afterEach, expect, test, vi } from "vitest";
import { Response } from "node-fetch";

const fetchMock = vi.fn();
vi.mock("node-fetch", async () => {
  const actual = await vi.importActual<typeof import("node-fetch")>("node-fetch");
  return { ...actual, default: (...args: unknown[]) => fetchMock(...args) };
});

import { HyperbrowserClient as Hyperbrowser } from "../../src/client";
import type { CreateSessionParams } from "../../src/types";

const client = () => new Hyperbrowser({ apiKey: "test-key", baseUrl: "https://example.test" });
const respond = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => fetchMock.mockReset());

const settings = {
  chromePolicy: { DefaultPopupsSetting: 1, URLAllowlist: ["example.com"] },
  timezone: "Europe/Berlin",
  locale: "de-DE",
} satisfies CreateSessionParams;

test("session creation sends the launch settings as given and returns them", async () => {
  const launchState = { ...settings, timezoneSource: "request" };
  fetchMock.mockResolvedValue(respond({ id: "session", launchState }));
  const session = await client().sessions.create(settings);
  expect(JSON.parse(fetchMock.mock.lastCall![1].body)).toEqual(settings);
  expect(session.launchState?.timezoneSource).toBe("request");
  expect(session.launchState?.chromePolicy).toEqual(settings.chromePolicy);
});

test("a policy that is not accepted reports its code and name", async () => {
  fetchMock.mockResolvedValue(
    respond({ message: "no", code: "CHROME_POLICY_NOT_ALLOWED", policies: ["ProxyMode"] }, 400)
  );
  await expect(
    client().sessions.create({ chromePolicy: { ProxyMode: "direct" } })
  ).rejects.toMatchObject({
    statusCode: 400,
    code: "CHROME_POLICY_NOT_ALLOWED",
    details: { policies: ["ProxyMode"] },
  });
});
