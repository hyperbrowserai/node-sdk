import { afterEach, expect, test, vi } from "vitest";
import { Response } from "node-fetch";

const fetchMock = vi.fn();
vi.mock("node-fetch", async () => {
  const actual = await vi.importActual<typeof import("node-fetch")>("node-fetch");
  return { ...actual, default: (...args: unknown[]) => fetchMock(...args) };
});

import { HyperbrowserClient as Hyperbrowser } from "../../src/client";
import type { ComputerActionResponse, SessionDetail } from "../../src/types";

const session = { computerActionEndpoint: "https://session.test/action" } as SessionDetail;
const actions = (timeout?: number) =>
  new Hyperbrowser({ apiKey: "test-key", baseUrl: "https://example.test", timeout }).computerAction;

/** Runs an action and returns what was sent. */
const send = async (run: () => Promise<ComputerActionResponse>) => {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: true })));
  await run();
  const init = fetchMock.mock.lastCall![1];
  return { body: JSON.parse(init.body), timeout: init.timeout as number };
};

afterEach(() => fetchMock.mockReset());

test("pointer actions send smooth and durationMs", async () => {
  const sdk = actions();
  const pacing = { smooth: true, durationMs: 400 };
  for (const run of [
    () => sdk.moveMouse(session, 1, 2, false, pacing),
    () => sdk.click(session, 1, 2, "left", 1, false, undefined, pacing),
    () => sdk.scroll(session, 1, 2, 0, 100, false, undefined, pacing),
    () =>
      sdk.drag(
        session,
        [
          { x: 1, y: 2 },
          { x: 3, y: 4 },
        ],
        false,
        undefined,
        pacing
      ),
  ]) {
    expect((await send(run)).body).toMatchObject(pacing);
  }
  const down = { x: 5, y: 6, ...pacing };
  expect((await send(() => sdk.mouseDown(session, "left", false, down))).body).toEqual({
    action: "mouse_down",
    button: "left",
    returnScreenshot: false,
    ...down,
  });
});

test("typing sends smooth, delayMs and typoChance", async () => {
  const sdk = actions();
  const smooth = { smooth: true, typoChance: 0.05 };
  expect((await send(() => sdk.typeText(session, "hi", false, smooth))).body).toMatchObject(smooth);
  expect(
    (await send(() => sdk.typeText(session, "hi", false, { delayMs: 20 }))).body
  ).toMatchObject({ delayMs: 20 });
});

test("requests without the options are unchanged", async () => {
  const sdk = actions();
  expect(await send(() => sdk.moveMouse(session, 1, 2))).toEqual({
    body: { action: "move_mouse", x: 1, y: 2, returnScreenshot: false },
    timeout: 30_000,
  });
  expect(await send(() => sdk.mouseDown(session))).toEqual({
    body: { action: "mouse_down", button: "left", returnScreenshot: false },
    timeout: 30_000,
  });
  expect(await send(() => sdk.typeText(session, "x".repeat(5_000)))).toMatchObject({
    timeout: 30_000,
  });
});

test("the request timeout outlasts slow input", async () => {
  const sdk = actions(10_000);
  const text = "x".repeat(100);
  const type = (options: object, value = text) =>
    send(() => sdk.typeText(session, value, false, options));

  expect((await type({ delayMs: 1_000 })).timeout).toBeGreaterThanOrEqual(10_000 + 100_000);
  expect((await type({ delayMs: 0 })).timeout).toBeGreaterThan(10_000);
  expect((await type({ smooth: true }, ".".repeat(100))).timeout).toBeGreaterThanOrEqual(
    10_000 + 52_500
  );
  // The session accepts up to an estimated 15 minutes, so 20 leaves room.
  expect((await type({ delayMs: 1_000 }, "x".repeat(20_000))).timeout).toBe(10_000 + 1_200_000);

  const path = [
    { x: 0, y: 0 },
    { x: 900, y: 0 },
  ];
  const drag = await send(() =>
    sdk.drag(session, path, false, undefined, { smooth: true, durationMs: 10_000 })
  );
  expect(drag.timeout).toBeGreaterThanOrEqual(10_000 + 12_000);
});
