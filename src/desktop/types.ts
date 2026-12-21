/**
 * What voxwm needs from a desktop session. Each backend (i3 on X11, Sway on Wayland) assembles a
 * Desktop from parts; nothing outside src/desktop knows which session it is running in.
 */
import type { KeyCombo } from "../actions/keys.ts";
import type { Direction, MouseButton, Point, Rect } from "../core/types.ts";

export interface WindowInfo {
  readonly id: number;
  /** X11 class or Wayland app_id, e.g. "firefox", "Alacritty". */
  readonly app: string;
  readonly title: string;
  readonly workspace: string;
  readonly focused: boolean;
  readonly rect: Rect;
  /** Layout of the container holding it: "splith", "splitv", "tabbed" or "stacked". */
  readonly container?: string;
  readonly floating?: boolean;
  /** The app's process, where the window manager reports it (Sway does, i3 doesn't). */
  readonly pid?: number;
}

export interface WorkspaceInfo {
  readonly num: number;
  readonly name: string;
  readonly focused: boolean;
  readonly visible: boolean;
  readonly output: string;
}

export interface OutputInfo {
  readonly name: string;
  readonly rect: Rect;
}

export interface WindowManager {
  readonly name: string;
  /** Runs one window-manager command, e.g. `workspace number 3`. */
  command(command: string, signal?: AbortSignal): Promise<void>;
  windows(signal?: AbortSignal): Promise<WindowInfo[]>;
  workspaces(signal?: AbortSignal): Promise<WorkspaceInfo[]>;
  /** The output (monitor) showing the focused workspace. */
  focusedOutput(signal?: AbortSignal): Promise<OutputInfo>;
  /** The `set $name value` variables in the window manager's config. */
  variables(signal?: AbortSignal): Promise<Readonly<Record<string, string>>>;
}

export interface Keyboard {
  press(combos: readonly KeyCombo[], signal?: AbortSignal): Promise<void>;
  type(text: string, signal?: AbortSignal): Promise<void>;
  /** Holds a combo down (the app sees key repeat) until `release`. */
  hold(combo: KeyCombo, signal?: AbortSignal): Promise<void>;
  release(combo: KeyCombo, signal?: AbortSignal): Promise<void>;
}

export interface Pointer {
  /** Moves to a point in the window manager's layout coordinates. */
  moveTo(point: Point, signal?: AbortSignal): Promise<void>;
  click(button: MouseButton, count: number, signal?: AbortSignal): Promise<void>;
  scroll(direction: Direction, amount: number, signal?: AbortSignal): Promise<void>;
}

/** Just the wheel, for pointers that scroll through a different tool than they click with. */
export type Wheel = Pick<Pointer, "scroll">;

/** One line of `voxwm doctor`. */
export interface HealthCheck {
  readonly ok: boolean;
  readonly label: string;
  readonly hint?: string;
}

export interface CaptureOptions {
  readonly format?: "png" | "jpeg";
  /** JPEG quality (1..100), ignored for PNG. */
  readonly quality?: number;
}

export interface ScreenCapture {
  /** A screenshot of one rectangle of the screen, in layout coordinates (PNG by default). */
  capture(rect: Rect, signal?: AbortSignal, options?: CaptureOptions): Promise<Buffer>;
}

export interface Desktop {
  readonly id: string;
  readonly wm: WindowManager;
  readonly keyboard: Keyboard;
  readonly pointer: Pointer;
  readonly screen: ScreenCapture;
}

export interface DesktopBackend {
  readonly id: string;
  /** External programs this backend runs, for `voxwm doctor`. */
  readonly tools: readonly string[];
  matches(env: NodeJS.ProcessEnv): boolean;
  create(env: NodeJS.ProcessEnv): Desktop;
  /** Checks beyond installed tools, such as a helper daemon running. */
  checks?(env: NodeJS.ProcessEnv): Promise<readonly HealthCheck[]>;
}
