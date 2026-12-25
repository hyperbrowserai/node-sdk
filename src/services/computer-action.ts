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
 * The session refuses an action it estimates at over 15 minutes. The estimate
 * is an average, so an accepted one can take somewhat longer.
 */
const MAX_ACTION_DURATION_MS = 20 * 60 * 1000;
/** The longest a smooth move takes when the caller doesn't set a duration. */
const MAX_AUTOMATIC_MOVE_MS = 2_000;
/** More than the average pause after any character of smooth typing, typos included. */
const SMOOTH_CHARACTER_MS = 600;
/** What sending one character costs on top of the caller's own delay. */
const CHARACTER_OVERHEAD_MS = 50;

/**
 * The most time that human-like or delayed input adds to an action. The request
 * must outlive it, or the client would give up while the input still runs.
 */
const inputDurationMs = (params: ComputerActionParams): number => {
  let duration = 0;
  if (params.action === ComputerAction.TYPE_TEXT) {
    if (params.smooth) {
      duration = params.text.length * SMOOTH_CHARACTER_MS;
    } else if (params.delayMs !== undefined) {
      duration = params.text.length * (params.delayMs + CHARACTER_OVERHEAD_MS);
    }
  } else if ("smooth" in params && params.smooth) {
    const moves = params.action === ComputerAction.DRAG ? params.path.length : 1;
    duration = (params.durationMs ?? 0) + moves * MAX_AUTOMATIC_MOVE_MS;
  }
  return Math.min(duration, MAX_ACTION_DURATION_MS);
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
