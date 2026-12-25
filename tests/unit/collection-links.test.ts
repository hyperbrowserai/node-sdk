import { describe, expect, test, vi } from "vitest";
import { HyperbrowserClient as Hyperbrowser, HyperbrowserError } from "../../src/client";
import { VaultsService } from "../../src/services/vaults";
import type { CollectionLink, CollectionLinkStatus } from "../../src/types";

const VAULT_ID = "6f1d3c1e-5b8a-4e6f-9a51-0c2b7f3d9e10";
const LINK_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

const link = (status: CollectionLinkStatus = "pending"): CollectionLink => ({
  id: LINK_ID,
  vaultId: VAULT_ID,
  status,
  siteName: null,
  fields: [
    {
      entry: "PASSWORD",
      type: "password",
      required: true,
      allowedOrigins: ["https://github.com"],
    },
  ],
  successUrl: null,
  errorUrl: null,
  expiresAt: "2030-01-01T00:00:00.000Z",
  completedAt: null,
  createdAt: "2029-12-31T23:30:00.000Z",
});

/** Answers the vault lookup by name, and gives every other request the next of `answers`. */
const mockLinks = (...answers: unknown[]) => {
  const vaults = new VaultsService("test-key", "https://api.example.com", 30_000);
  vi.spyOn(vaults as any, "request").mockResolvedValue({
    vaults: [{ id: VAULT_ID, name: "github-login" }],
  });
  const request = vi
    .spyOn(vaults.collectionLinks as any, "request")
    .mockImplementation(async () => {
      const answer = answers.length > 1 ? answers.shift() : answers[0];
      if (answer instanceof Error) throw answer;
      return answer;
    });
  return { links: vaults.collectionLinks, request };
};

const outage = () => new HyperbrowserError("unavailable", { statusCode: 503, retryable: true });

describe("collection links", () => {
  test("create takes a vault's name and returns the URL", async () => {
    const url = "https://connect.example.com/collect#token";
    const { links, request } = mockLinks({ ...link(), url });
    const params = {
      fields: [{ entry: "PASSWORD", type: "password" as const }],
      allowedOrigins: ["https://github.com"],
    };
    expect((await links.create("github-login", params)).url).toBe(url);
    const [path, init] = request.mock.calls[0] as any[];
    expect(path).toBe(`/vaults/${VAULT_ID}/collection-links`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual(params);
  });

  test("list, get and revoke use the API's routes", async () => {
    const { links, request } = mockLinks({});
    await links.list("github-login", { page: 2 });
    await links.get(LINK_ID);
    await links.revoke(LINK_ID);
    expect(request.mock.calls).toEqual([
      [`/vaults/${VAULT_ID}/collection-links`, undefined, { page: 2, limit: undefined }],
      [`/collection-links/${LINK_ID}`],
      [`/collection-links/${LINK_ID}`, { method: "DELETE" }],
    ]);
    expect(() => links.get(" ")).toThrow(/link ID is required/);
  });

  test.each(["completed", "expired", "revoked"] as const)(
    "waiting returns a link once it is %s",
    async (status) => {
      const { links, request } = mockLinks(link(), outage(), link(), link(status));
      const done = await links.waitForCompletion(LINK_ID, { pollIntervalMs: 1 });
      expect(done.status).toBe(status);
      expect(request).toHaveBeenCalledTimes(4);
    }
  );

  test("waiting stops at the timeout, on refusals and on lasting outages", async () => {
    await expect(
      mockLinks(link()).links.waitForCompletion(LINK_ID, { pollIntervalMs: 1, timeoutMs: 10 })
    ).rejects.toMatchObject({ code: "wait_timeout" });

    const missing = mockLinks(new HyperbrowserError("not found", { statusCode: 404 }));
    await expect(missing.links.waitForCompletion(LINK_ID)).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(missing.request).toHaveBeenCalledTimes(1);

    const down = mockLinks(outage());
    await expect(
      down.links.waitForCompletion(LINK_ID, { pollIntervalMs: 1 })
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(down.request).toHaveBeenCalledTimes(5);
  });

  test("the client's timeout reaches collection links", () => {
    const client = new Hyperbrowser({ apiKey: "k", timeout: 1234 });
    expect((client.vaults.collectionLinks as any).timeout).toBe(1234);
  });
});
