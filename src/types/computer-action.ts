/**
 * Computer action types enumeration
 */
export enum ComputerAction {
  CLICK = "click",
  DRAG = "drag",
  HOLD_KEY = "hold_key",
  MOUSE_DOWN = "mouse_down",
  MOUSE_UP = "mouse_up",
  PRESS_KEYS = "press_keys",
  MOVE_MOUSE = "move_mouse",
  SCREENSHOT = "screenshot",
  CURSOR_POSITION = "cursor_position",
  SCROLL = "scroll",
  TYPE_TEXT = "type_text",
  GET_CLIPBOARD_TEXT = "get_clipboard_text",
  PUT_SELECTION_TEXT = "put_selection_text",
  LIST_WINDOWS = "list_windows",
}

export type ComputerActionMouseButton = "left" | "right" | "middle" | "back" | "forward" | "wheel";

/**
 * Coordinate model for drag actions
 */
export interface Coordinate {
  x: number;
  y: number;
}

/** Human-like pointer movement for one mouse action. */
export interface SmoothPointerOptions {
  /** Move the pointer along a curved path instead of jumping. Defaults to false. */
  smooth?: boolean;
  /**
   * How long the smooth movement takes, 50 to 5000 ms (up to 10000 ms for a
   * whole drag). By default it depends on the distance. Ignored without `smooth`.
   */
  durationMs?: number;
}

/** Options for pressing a mouse button. */
export interface MouseDownOptions extends SmoothPointerOptions {
  /** With `smooth`, and together with `y`: move here before pressing. */
  x?: number;
  y?: number;
}

/** Pacing for typed text. */
export interface TypeTextOptions {
  /** Type with uneven, human-like pauses. Defaults to false. */
  smooth?: boolean;
  /** A fixed pause after each character, 0 to 1000 ms. Ignored with `smooth`. */
  delayMs?: number;
  /**
   * The chance per letter or digit, 0 to 0.10, of typing a neighbouring key and
   * correcting it. Defaults to 0. Ignored without `smooth`.
   */
  typoChance?: number;
}

/**
 * Parameters for click action
 */
export interface ClickActionParams extends SmoothPointerOptions {
  action: ComputerAction.CLICK;
  x?: number;
  y?: number;
  button?: ComputerActionMouseButton;
  numClicks?: number;
  keys?: string[];
  returnScreenshot?: boolean;
}

/**
 * Parameters for drag action
 */
export interface DragActionParams extends SmoothPointerOptions {
  action: ComputerAction.DRAG;
  path: Coordinate[];
  keys?: string[];
  returnScreenshot?: boolean;
}

/**
 * Parameters for press keys action
 */
export interface PressKeysActionParams {
  action: ComputerAction.PRESS_KEYS;
  keys: string[];
  returnScreenshot?: boolean;
}

/**
 * Parameters for move mouse action
 */
export interface MoveMouseActionParams extends SmoothPointerOptions {
  action: ComputerAction.MOVE_MOUSE;
  x: number;
  y: number;
  returnScreenshot?: boolean;
}

/**
 * Parameters for screenshot action
 */
export interface ScreenshotActionParams {
  action: ComputerAction.SCREENSHOT;
}

/** Parameters for reading the desktop cursor position. */
export interface CursorPositionActionParams {
  action: ComputerAction.CURSOR_POSITION;
  returnScreenshot?: boolean;
}

/**
 * Parameters for scroll action
 */
export interface ScrollActionParams extends SmoothPointerOptions {
  action: ComputerAction.SCROLL;
  x: number;
  y: number;
  keys?: string[];
  scrollX: number;
  scrollY: number;
  returnScreenshot?: boolean;
}

/** Parameters for scrolling without moving the desktop cursor. */
export type ScrollAtCursorActionParams = Omit<
  ScrollActionParams,
  "x" | "y" | keyof SmoothPointerOptions
>;

/**
 * Parameters for type text action
 */
export interface TypeTextActionParams extends TypeTextOptions {
  action: ComputerAction.TYPE_TEXT;
  text: string;
  returnScreenshot?: boolean;
}

/**
 * Parameters for hold key action
 */
export interface HoldKeyActionParams {
  action: ComputerAction.HOLD_KEY;
  key: string;
  duration: number;
  returnScreenshot?: boolean;
}

/**
 * Parameters for mouse down action
 */
export interface MouseDownActionParams extends MouseDownOptions {
  action: ComputerAction.MOUSE_DOWN;
  button?: ComputerActionMouseButton;
  returnScreenshot?: boolean;
}

/**
 * Parameters for mouse up action
 */
export interface MouseUpActionParams {
  action: ComputerAction.MOUSE_UP;
  button?: ComputerActionMouseButton;
  returnScreenshot?: boolean;
}

export interface GetClipboardTextActionParams {
  action: ComputerAction.GET_CLIPBOARD_TEXT;
  returnScreenshot?: boolean;
}

export interface PutSelectionTextActionParams {
  action: ComputerAction.PUT_SELECTION_TEXT;
  text: string;
  returnScreenshot?: boolean;
}

/**
 * Parameters for list windows action.
 */
export interface ListWindowsActionParams {
  action: ComputerAction.LIST_WINDOWS;
  returnScreenshot?: boolean;
}

/**
 * Union type for all computer action parameters
 */
export type ComputerActionParams =
  | ClickActionParams
  | DragActionParams
  | PressKeysActionParams
  | MoveMouseActionParams
  | ScreenshotActionParams
  | CursorPositionActionParams
  | ScrollActionParams
  | ScrollAtCursorActionParams
  | TypeTextActionParams
  | HoldKeyActionParams
  | MouseDownActionParams
  | MouseUpActionParams
  | GetClipboardTextActionParams
  | PutSelectionTextActionParams
  | ListWindowsActionParams;

export interface ComputerActionResponseDataClipboardText {
  clipboardText?: string;
}

/**
 * A single visible top-level X11/native window entry.
 */
export interface ComputerActionWindow {
  id: string;
  name: string;
  active: boolean;
}

/**
 * Response data for the list windows action.
 */
export interface ComputerActionResponseDataListWindows {
  activeWindowId: string;
  windows: ComputerActionWindow[];
}

/** Desktop cursor coordinates in physical screen pixels. */
export interface ComputerActionResponseDataCursorPosition {
  x: number;
  y: number;
}

export type ComputerActionResponseData =
  | ComputerActionResponseDataCursorPosition
  | ComputerActionResponseDataClipboardText
  | ComputerActionResponseDataListWindows;

/**
 * Response from computer action API
 */
export interface ComputerActionResponse {
  success: boolean;
  screenshot?: string;
  data?: ComputerActionResponseData;
  error?: string;
  message?: string;
}
