import { describe, expect, expectTypeOf, test } from "vitest";
import type {
  BatchScrapeJobResponse,
  ClickActionParams,
  DragActionParams,
  FetchResponseData,
  ScrollActionParams,
  ScrollAtCursorActionParams,
  ComputerActionParams,
  ComputerActionResponseData,
  ComputerActionResponse,
  CursorPositionActionParams,
  ComputerActionResponseDataCursorPosition,
  CompleteSandboxImageBuildParams,
  CreateSandboxImageBuildParams,
  CreateSandboxParams,
  FirecrackerSandbox,
  GpuSandbox,
  CreateSessionParams,
  CreateSessionProfile,
  FetchActionReplay,
  FetchActionStep,
  FetchBrowserOptions,
  FetchParams,
  OperatingSystem,
  GetBatchScrapeJobParams,
  GetWebCrawlJobParams,
  PageData,
  SessionLaunchState,
  Sandbox,
  SandboxExecParams,
  SandboxImageBuildInputFormat,
  SandboxImageBuildListParams,
  SandboxImageBuildStatus,
  SandboxProcessResult,
  SandboxRegion,
  SandboxImageListResponse,
  SandboxNetworkPolicy,
  SandboxRuntimeTarget,
  SandboxListParams,
  SandboxSnapshotListResponse,
  SandboxSnapshotSummary,
  ScrapedPage,
  ScreenshotOptions,
  Session,
  SessionProfile,
  SessionRecording,
  SessionRegion,
  SessionStatus,
  StartBatchScrapeJobParams,
  StartBatchScrapeJobResponse,
  StartWebCrawlJobParams,
  StartWebCrawlJobResponse,
  VolumeListResponse,
  WebCrawlJobResponse,
  WebCrawlJobStatus,
  WebCrawlJobStatusResponse,
  WebCrawlOptions,
} from "../../src/types";
import { ComputerAction } from "../../src/types";
import { ComputerActionService } from "../../src/services/computer-action";
import type { Hyperbrowser } from "../../src";

function sharedResponseConsumer(data: ComputerActionResponseData): string {
  if ("x" in data) return String(data.x);
  if ("windows" in data) return data.activeWindowId;
  return data.clipboardText ?? "";
}

function actionConsumer(params: ComputerActionParams): string {
  switch (params.action) {
    case ComputerAction.CLICK:
    case ComputerAction.DRAG:
    case ComputerAction.HOLD_KEY:
    case ComputerAction.MOUSE_DOWN:
    case ComputerAction.MOUSE_UP:
    case ComputerAction.PRESS_KEYS:
    case ComputerAction.MOVE_MOUSE:
    case ComputerAction.SCREENSHOT:
    case ComputerAction.CURSOR_POSITION:
    case ComputerAction.SCROLL:
    case ComputerAction.TYPE_TEXT:
    case ComputerAction.GET_CLIPBOARD_TEXT:
    case ComputerAction.PUT_SELECTION_TEXT:
    case ComputerAction.LIST_WINDOWS:
      return params.action;
    default: {
      const exhaustive: never = params;
      return exhaustive;
    }
  }
}

describe("public type compatibility", () => {
  test("accepts sandbox and snapshot objects created before secrets metadata existed", () => {
    expectTypeOf<Omit<FirecrackerSandbox, "containsSecrets">>().toExtend<Sandbox>();
    expectTypeOf<Omit<GpuSandbox, "containsSecrets">>().toExtend<Sandbox>();
    expectTypeOf<
      Omit<SandboxSnapshotSummary, "containsSecrets">
    >().toExtend<SandboxSnapshotSummary>();
  });

  test("keeps CPU creation non-nullable and narrows GPU runtimes only once ready", () => {
    // Compile consumer calls without making HTTP requests.
    async function consumer(client: Hyperbrowser, params: CreateSandboxParams) {
      const { sandboxes } = client;
      const cpu = await sandboxes.create({ imageName: "node", runtimeClass: "firecracker" });
      expectTypeOf(cpu.status).toEqualTypeOf<SessionStatus | "stopping">();
      const url: string = cpu.runtime.baseUrl;
      const implicit = await sandboxes.create({ imageName: "node" });
      const snapshot = await sandboxes.startFromSnapshot({ snapshotName: "saved" });
      expectTypeOf(implicit.runtime).toEqualTypeOf<SandboxRuntimeTarget>();
      expectTypeOf(snapshot.runtime).toEqualTypeOf<SandboxRuntimeTarget>();
      expectTypeOf(snapshot.status).toEqualTypeOf<SessionStatus | "stopping">();
      expectTypeOf((await cpu.info()).runtime).toEqualTypeOf<SandboxRuntimeTarget>();

      const gpu = await sandboxes.create({ imageName: "cuda", gpu: "L4" });
      expectTypeOf(gpu.runtime).toEqualTypeOf<SandboxRuntimeTarget | null>();
      const ready = await gpu.waitUntilReady();
      const readyUrl: string = ready.runtime.baseUrl;
      const dynamic = await sandboxes.create(params);
      expectTypeOf(dynamic.runtime).toEqualTypeOf<SandboxRuntimeTarget | null>();
      const handle = await sandboxes.get(cpu.id);
      if (handle.runtimeClass === "firecracker") {
        expectTypeOf(handle.runtime).toEqualTypeOf<SandboxRuntimeTarget>();
      }
      const listed = (await sandboxes.list({ status: "active" })).sandboxes[0];
      if (listed.runtimeClass === "gvisor-cpu") {
        expectTypeOf(listed.runtime).toEqualTypeOf<SandboxRuntimeTarget | null>();
      } else {
        expectTypeOf(listed.runtime).toEqualTypeOf<SandboxRuntimeTarget>();
      }
      return { url, readyUrl };
    }
    expectTypeOf(consumer).toBeFunction();
    expectTypeOf<SandboxListParams["status"]>().toEqualTypeOf<SessionStatus | undefined>();
  });

  test("exports cursor-position requests and typed coordinates with optional pointer modifiers", () => {
    const request: CursorPositionActionParams = { action: ComputerAction.CURSOR_POSITION };
    const response: ComputerActionResponseDataCursorPosition = { x: 10, y: 20 };
    const scroll: ScrollAtCursorActionParams = {
      action: ComputerAction.SCROLL,
      scrollX: 0,
      scrollY: 1,
      keys: ["Shift_L"],
    };
    expect(request.action).toBe("cursor_position");
    expect(response).toEqual({ x: 10, y: 20 });
    expect(scroll).not.toHaveProperty("x");
    expect(actionConsumer(scroll)).toBe("scroll");
    expectTypeOf<ScrollAtCursorActionParams>().toExtend<ComputerActionParams>();
    expectTypeOf<ClickActionParams["keys"]>().toEqualTypeOf<string[] | undefined>();
    expectTypeOf<DragActionParams["keys"]>().toEqualTypeOf<string[] | undefined>();
    expectTypeOf<ScrollActionParams["keys"]>().toEqualTypeOf<string[] | undefined>();
  });

  test("preserves coordinate contracts and uses shared cursor responses", () => {
    const actionNames: Record<ComputerAction, string> = {
      click: "click",
      drag: "drag",
      hold_key: "hold_key",
      mouse_down: "mouse_down",
      mouse_up: "mouse_up",
      press_keys: "press_keys",
      move_mouse: "move_mouse",
      screenshot: "screenshot",
      cursor_position: "cursor_position",
      scroll: "scroll",
      type_text: "type_text",
      get_clipboard_text: "get_clipboard_text",
      put_selection_text: "put_selection_text",
      list_windows: "list_windows",
    };
    const scroll: ScrollActionParams = {
      action: ComputerAction.SCROLL,
      x: 10,
      y: 20,
      scrollX: 0,
      scrollY: 1,
    };
    const x: number = scroll.x;
    const y: number = scroll.y;
    expect(x + y).toBe(30);
    expect(actionNames[scroll.action]).toBe("scroll");
    expect(actionConsumer(scroll)).toBe("scroll");
    expect(actionConsumer({ action: ComputerAction.CURSOR_POSITION })).toBe("cursor_position");
    expect(sharedResponseConsumer({ clipboardText: "hello" })).toBe("hello");
    expect(sharedResponseConsumer({ x: 10, y: 20 })).toBe("10");
    const cursor: ComputerActionResponse = { success: true, data: { x: 10, y: 20 } };
    if (cursor.data && "x" in cursor.data) {
      const x: number = cursor.data.x;
      const y: number = cursor.data.y;
      expect(x + y).toBe(30);
    }
    expectTypeOf<ScrollActionParams["x"]>().toEqualTypeOf<number>();
    expectTypeOf<ScrollActionParams["y"]>().toEqualTypeOf<number>();
    expectTypeOf<Parameters<ComputerActionService["click"]>[1]>().toEqualTypeOf<number>();
    expectTypeOf<Parameters<ComputerActionService["click"]>[2]>().toEqualTypeOf<number>();
    expectTypeOf<Parameters<ComputerActionService["scroll"]>[1]>().toEqualTypeOf<number>();
    expectTypeOf<Parameters<ComputerActionService["scroll"]>[2]>().toEqualTypeOf<number>();
    expectTypeOf<Parameters<ComputerActionService["scroll"]>[3]>().toEqualTypeOf<number>();
    expectTypeOf<Parameters<ComputerActionService["scroll"]>[4]>().toEqualTypeOf<number>();
    expectTypeOf<ReturnType<ComputerActionService["scroll"]>>().toEqualTypeOf<
      Promise<ComputerActionResponse>
    >();
    expectTypeOf<ReturnType<ComputerActionService["cursorPosition"]>>().toEqualTypeOf<
      Promise<ComputerActionResponse>
    >();
  });
  test("keeps newly available response data optional", () => {
    const imageResponse: SandboxImageListResponse = { images: [] };
    const snapshotResponse: SandboxSnapshotListResponse = { snapshots: [] };
    const volumeResponse: VolumeListResponse = { volumes: [] };

    expect(imageResponse.totalCount).toBeUndefined();
    expect(snapshotResponse.page).toBeUndefined();
    expect(volumeResponse.perPage).toBeUndefined();
    expectTypeOf<Sandbox["network"]>().toEqualTypeOf<SandboxNetworkPolicy | null | undefined>();
  });

  test("exposes the HTTP status and final URL of fetched pages as optional fields", () => {
    const withoutStatusFields: FetchResponseData = { markdown: "# Title" };
    const blockedPage: PageData = {
      url: "https://example.com/old",
      status: "completed",
      statusCode: 403,
      finalUrl: "https://example.com/blocked",
    };

    expect(withoutStatusFields.statusCode).toBeUndefined();
    expect(blockedPage.statusCode).toBe(403);
    expectTypeOf<FetchResponseData["statusCode"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<FetchResponseData["finalUrl"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<PageData["statusCode"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<PageData["finalUrl"]>().toEqualTypeOf<string | undefined>();
  });

  test("exposes operatingSystem and disableSoftwareWebGL on fetch browser options, session creation and launch state", () => {
    const browser: FetchBrowserOptions = { operatingSystem: "macos", disableSoftwareWebGL: true };
    const session: CreateSessionParams = { disableSoftwareWebGL: true };
    const launchState: SessionLaunchState = { disableSoftwareWebGL: true };

    expect(browser.operatingSystem).toBe("macos");
    expect(session.disableSoftwareWebGL).toBe(true);
    expect(launchState.disableSoftwareWebGL).toBe(true);
    expectTypeOf<FetchBrowserOptions["operatingSystem"]>().toEqualTypeOf<
      OperatingSystem | undefined
    >();
    expectTypeOf<FetchBrowserOptions["disableSoftwareWebGL"]>().toEqualTypeOf<
      boolean | undefined
    >();
    expectTypeOf<CreateSessionParams["disableSoftwareWebGL"]>().toEqualTypeOf<
      boolean | undefined
    >();
    expectTypeOf<SessionLaunchState["disableSoftwareWebGL"]>().toEqualTypeOf<boolean | undefined>();
  });

  test("exposes every fetch action step and the actionReplay response on fetch", () => {
    const steps: FetchActionStep[] = [
      { type: "click", selector: "#go", button: "right", doubleClick: true, timeoutMs: 1000 },
      { type: "click", selector: "#go" },
      { type: "type", selector: "input", text: "hi", delayMs: 10, clear: true, timeoutMs: 1000 },
      { type: "type", selector: "input", text: "hi" },
      { type: "scroll", deltaY: 400, deltaX: 10, timeoutMs: 1000 },
      { type: "scroll", deltaY: 400 },
      { type: "scroll", to: "end", timeoutMs: 1000 },
      { type: "wait", until: "duration", durationMs: 500 },
      { type: "wait", until: "selector", selector: ".ready", state: "hidden", timeoutMs: 1000 },
      { type: "wait", until: "selector", selector: ".ready" },
      { type: "wait", until: "state", state: "networkidle", timeoutMs: 1000, idleTimeMs: 250 },
      { type: "js", code: "document.title", timeoutMs: 1000 },
    ];
    const params: FetchParams = {
      url: "https://example.com",
      actions: { mode: "bestEffort", timeoutMs: 20_000, steps },
    };
    const minimal: FetchParams = {
      url: "https://example.com",
      actions: {
        mode: "strict",
        steps: [
          { type: "wait", until: "selector", selector: "#app", timeoutMs: 5000 },
          { type: "js", code: "window.scrollTo(0, 0)" },
        ],
      },
    };
    const replay: FetchActionReplay = {
      strictMode: false,
      failures: [
        {
          stepIndex: 1,
          step: { type: "js", code: "[redacted]" },
          pageUrlAtFailure: "https://example.com/",
          timeoutMsApplied: 1000,
          timedOut: true,
          error: { name: "HardTimeoutError", message: "timed out" },
        },
      ],
      results: [{ stepIndex: 0, value: "Example" }],
    };
    const data: FetchResponseData = { actionReplay: replay };

    expect(JSON.parse(JSON.stringify(params)).actions.steps).toHaveLength(steps.length);
    expect(minimal.actions?.mode).toBe("strict");
    expect(data.actionReplay?.failures[0].timedOut).toBe(true);
    expectTypeOf<NonNullable<FetchParams["actions"]>["mode"]>().toEqualTypeOf<
      "strict" | "bestEffort" | undefined
    >();
    expectTypeOf<FetchResponseData["actionReplay"]>().toEqualTypeOf<FetchActionReplay | undefined>();
    expectTypeOf<FetchActionStep["type"]>().toEqualTypeOf<
      "click" | "type" | "scroll" | "wait" | "js"
    >();
    // @ts-expect-error selector waits need a selector
    const _badWait: FetchActionStep = { type: "wait", until: "selector" };
    // @ts-expect-error duration waits do not accept timeoutMs
    const _badDuration: FetchActionStep = { type: "wait", until: "duration", durationMs: 1, timeoutMs: 1 };
    void _badWait;
    void _badDuration;
  });

  test("includes public server region and status values", () => {
    const region: SessionRegion = "us";
    const status: SessionStatus = "close-error";

    expect(region).toBe("us");
    expect(status).toBe("close-error");
  });

  test("only accepts the image build formats and platform supported by the server", () => {
    expectTypeOf<CreateSandboxImageBuildParams["inputFormat"]>().toEqualTypeOf<
      SandboxImageBuildInputFormat | undefined
    >();
    expectTypeOf<SandboxImageBuildInputFormat>().toEqualTypeOf<
      | "rootfs_export_tar_gz"
      | "dockerfile_context_tar_gz"
      | "dockerfile_context_manifest_v1"
      | "docker_image_manifest_v1"
    >();
    expectTypeOf<CreateSandboxImageBuildParams["sourcePlatform"]>().toEqualTypeOf<
      "linux/amd64" | undefined
    >();
    expectTypeOf<CompleteSandboxImageBuildParams["inputFormat"]>().toEqualTypeOf<
      SandboxImageBuildInputFormat | undefined
    >();
    expectTypeOf<CreateSandboxImageBuildParams["builderCpus"]>().toEqualTypeOf<
      number | undefined
    >();
    expectTypeOf<SandboxExecParams["maxOutputBytes"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<SandboxProcessResult["outputTruncated"]>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<SandboxImageBuildListParams["status"]>().toEqualTypeOf<
      SandboxImageBuildStatus | undefined
    >();
    expectTypeOf<"cancelled">().not.toExtend<SandboxImageBuildStatus>();
    expectTypeOf<"BUILDING">().not.toExtend<SandboxImageBuildStatus>();
    expectTypeOf<"canceled">().toExtend<SandboxImageBuildStatus>();
  });

  test("exports web crawl, batch scrape, and session types from root types barrel", () => {
    expectTypeOf<WebCrawlJobStatus>().toEqualTypeOf<
      "pending" | "running" | "completed" | "failed"
    >();
    expectTypeOf<StartWebCrawlJobParams["crawlOptions"]>().toEqualTypeOf<
      WebCrawlOptions | undefined
    >();
    expectTypeOf<GetWebCrawlJobParams["batchSize"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<StartWebCrawlJobResponse["jobId"]>().toEqualTypeOf<string>();
    expectTypeOf<WebCrawlJobStatusResponse["status"]>().toEqualTypeOf<WebCrawlJobStatus>();
    expectTypeOf<WebCrawlJobResponse["status"]>().toEqualTypeOf<WebCrawlJobStatus>();

    expectTypeOf<StartBatchScrapeJobParams["urls"]>().toEqualTypeOf<string[]>();
    expectTypeOf<StartBatchScrapeJobResponse["jobId"]>().toEqualTypeOf<string>();
    expectTypeOf<BatchScrapeJobResponse["data"]>().toEqualTypeOf<ScrapedPage[] | undefined>();
    expectTypeOf<GetBatchScrapeJobParams["page"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<ScreenshotOptions["fullPage"]>().toEqualTypeOf<boolean | undefined>();

    expectTypeOf<SessionRecording["timestamp"]>().toEqualTypeOf<number>();
    expectTypeOf<CreateSessionProfile["persistNetworkCache"]>().toEqualTypeOf<
      boolean | undefined
    >();
    expectTypeOf<SessionProfile["persistNetworkCache"]>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<Session["duration"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<Session["proxyDataConsumed"]>().toEqualTypeOf<string | undefined>();
  });
});

describe("sandbox regions", () => {
  test("sandboxes accept Spot regions and regions added after this release", () => {
    expectTypeOf<"us-central-spot">().toExtend<SandboxRegion>();
    const params: CreateSandboxParams[] = [
      { imageName: "node", region: "us-central-spot" },
      { imageName: "node", region: "a-region-added-later" },
    ];
    expect(params).toHaveLength(2);
    // Browser sessions keep their own closed list.
    expectTypeOf<"us-central-spot">().not.toExtend<SessionRegion>();
  });
});
