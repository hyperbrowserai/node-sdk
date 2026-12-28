import { SessionDetail } from "../types";
import {
  ComputerAction,
  ComputerActionParams,
  ComputerActionResponse,
  Coordinate,
  ComputerActionMouseButton,
  MouseDownOptions,
  SmoothPointerOptions,
  TypeTextOptions,
} from "../types/computer-action";
import { BaseService } from "./base";
import { HyperbrowserError } from "../client";

/**
 * The most time that human-like or delayed input adds to an action. The request
 * must outlive it, or the client would give up while the input still runs.
 */
const inputDurationMs = (params: ComputerActionParams): number => {
  const paced =
    ("smooth" in params && params.smooth) || ("delayMs" in params && params.delayMs !== undefined);
  if (!paced) return 0;
  // Up to 10 seconds for a pointer move, and 2 for each character or drag point.
  const steps = "text" in params ? params.text.length : "path" in params ? params.path.length : 0;
  // The session refuses input that it estimates at over 15 minutes.
  return Math.min(10_000 + steps * 2_000, 20 * 60_000);
};

export class ComputerActionService extends BaseService {
  private async executeRequest(
    session: SessionDetail | string,
    params: ComputerActionParams
  ): Promise<ComputerActionResponse> {
    try {
      let sessionDetail: SessionDetail;

      if (typeof session === "string") {
        sessionDetail = await this.request<SessionDetail>(`/session/${session}`);
      } else {
        sessionDetail = session;
      }

      if (!sessionDetail.computerActionEndpoint) {
        throw new HyperbrowserError(
          "Computer action endpoint not available for this session",
          undefined
        );
      }

      return await this.request<ComputerActionResponse>(
        sessionDetail.computerActionEndpoint,
        {
          method: "POST",
          body: JSON.stringify(params),
          timeout: this.timeout + inputDurationMs(params),
        },
        undefined,
        true
      );
    } catch (error) {
      if (error instanceof HyperbrowserError) {
        throw error;
      }
      throw new HyperbrowserError("Failed to execute computer action", undefined);
    }
  }

  async click(
    session: SessionDetail | string,
    x: number,
    y: number,
    button: ComputerActionMouseButton = "left",
    numClicks: number = 1,
    returnScreenshot: boolean = false,
    keys?: string[],
    options: SmoothPointerOptions = {}
  ): Promise<ComputerActionResponse> {
    return this.executeRequest(session, {
      action: ComputerAction.CLICK,
      x,
      y,
      button,
      numClicks,
      keys,
      returnScreenshot,
      smooth: options.smooth,
      durationMs: options.durationMs,
    });
  }

  async clickAtCursor(
    session: SessionDetail | string,
    button: ComputerActionMouseButton = "left",
    numClicks: number = 1,
    returnScreenshot: boolean = false,
    keys?: string[]
  ): Promise<ComputerActionResponse> {
    return this.executeRequest(session, {
      action: ComputerAction.CLICK,
      button,
      numClicks,
      returnScreenshot,
      keys,
    });
  }

  async typeText(
    session: SessionDetail | string,
    text: string,
    returnScreenshot: boolean = false,
    options: TypeTextOptions = {}
  ): Promise<ComputerActionResponse> {
    return this.executeRequest(session, {
      action: ComputerAction.TYPE_TEXT,
      text,
      returnScreenshot,
      smooth: options.smooth,
      delayMs: options.delayMs,
      typoChance: options.typoChance,
    });
  }

  async screenshot(session: SessionDetail | string): Promise<ComputerActionResponse> {
    return this.executeRequest(session, {
      action: ComputerAction.SCREENSHOT,
    });
  }

  async cursorPosition(
    session: SessionDetail | string,
    returnScreenshot: boolean = false
  ): Promise<ComputerActionResponse> {
    return this.executeRequest(session, {
      action: ComputerAction.CURSOR_POSITION,
      returnScreenshot,
    });
  }

  async pressKeys(
    session: SessionDetail | string,
    keys: string[],
    returnScreenshot: boolean = false
  ): Promise<ComputerActionResponse> {
    return this.executeRequest(session, {
      action: ComputerAction.PRESS_KEYS,
      keys,
      returnScreenshot,
    });
  }

  async drag(
    session: SessionDetail | string,
    path: Coordinate[],
    returnScreenshot: boolean = false,
    keys?: string[],
    options: SmoothPointerOptions = {}
  ): Promise<ComputerActionResponse> {
    return this.executeRequest(session, {
      action: ComputerAction.DRAG,
      path,
      keys,
      returnScreenshot,
      smooth: options.smooth,
      durationMs: options.durationMs,
    });
  }

  async moveMouse(
    session: SessionDetail | string,
    x: number,
    y: number,
    returnScreenshot: boolean = false,
    options: SmoothPointerOptions = {}
  ): Promise<ComputerActionResponse> {
    return this.executeRequest(session, {
      action: ComputerAction.MOVE_MOUSE,
      x,
      y,
      returnScreenshot,
      smooth: options.smooth,
      durationMs: options.durationMs,
    });
  }

  async scroll(
    session: SessionDetail | string,
    x: number,
    y: number,
    scrollX: number,
    scrollY: number,
    returnScreenshot: boolean = false,
    keys?: string[],
    options: SmoothPointerOptions = {}
  ): Promise<ComputerActionResponse> {
    return this.executeRequest(session, {
      action: ComputerAction.SCROLL,
      x,
      y,
      scrollX,
      scrollY,
      keys,
      returnScreenshot,
      smooth: options.smooth,
      durationMs: options.durationMs,
    });
  }

  async scrollAtCursor(
    session: SessionDetail | string,
    scrollX: number = 0,
    scrollY: number = 0,
    returnScreenshot: boolean = false,
    keys?: string[]
  ): Promise<ComputerActionResponse> {
    return this.executeRequest(session, {
      action: ComputerAction.SCROLL,
      scrollX,
      scrollY,
      returnScreenshot,
      keys,
    });
  }

  async holdKey(
    session: SessionDetail | string,
    key: string,
    duration: number,
    returnScreenshot: boolean = false
  ): Promise<ComputerActionResponse> {
    return this.executeRequest(session, {
      action: ComputerAction.HOLD_KEY,
      key,
      duration,
      returnScreenshot,
    });
  }

  async mouseDown(
    session: SessionDetail | string,
    button: ComputerActionMouseButton = "left",
    returnScreenshot: boolean = false,
    options: MouseDownOptions = {}
  ): Promise<ComputerActionResponse> {
    return this.executeRequest(session, {
      action: ComputerAction.MOUSE_DOWN,
      button,
      returnScreenshot,
      x: options.x,
      y: options.y,
      smooth: options.smooth,
      durationMs: options.durationMs,
    });
  }

  async mouseUp(
    session: SessionDetail | string,
    button: ComputerActionMouseButton = "left",
    returnScreenshot: boolean = false
  ): Promise<ComputerActionResponse> {
    return this.executeRequest(session, {
      action: ComputerAction.MOUSE_UP,
      button,
      returnScreenshot,
    });
  }

  async getClipboardText(
    session: SessionDetail | string,
    returnScreenshot: boolean = false
  ): Promise<ComputerActionResponse> {
    return this.executeRequest(session, {
      action: ComputerAction.GET_CLIPBOARD_TEXT,
      returnScreenshot,
    });
  }

  async putSelectionText(
    session: SessionDetail | string,
    text: string,
    returnScreenshot: boolean = false
  ): Promise<ComputerActionResponse> {
    return this.executeRequest(session, {
      action: ComputerAction.PUT_SELECTION_TEXT,
      text,
      returnScreenshot,
    });
  }

  async listWindows(
    session: SessionDetail | string,
    returnScreenshot: boolean = false
  ): Promise<ComputerActionResponse> {
    return this.executeRequest(session, {
      action: ComputerAction.LIST_WINDOWS,
      returnScreenshot,
    });
  }
}
