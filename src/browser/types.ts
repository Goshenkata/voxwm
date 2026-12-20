/** What voxwm knows about browsers: their tabs, through the voxwm extension. */
import type { ItemMatcher } from "../util/match.ts";

export const BROWSER_NAMES = ["chromium", "firefox"] as const;
export type BrowserName = (typeof BROWSER_NAMES)[number];

export interface BrowserTab {
  readonly browser: BrowserName;
  readonly id: number;
  readonly windowId: number;
  /** 0-based position in its window. */
  readonly index: number;
  readonly title: string;
  readonly url: string;
  readonly active: boolean;
  /** In the browser window that had focus last. */
  readonly windowFocused: boolean;
}

export const HISTORY_DIRECTIONS = ["back", "forward"] as const;
export type HistoryDirection = (typeof HISTORY_DIRECTIONS)[number];
/** Most pages one back/forward request may move; the extension enforces the same limit. */
export const MAX_HISTORY_STEPS = 10;

/** Tab operations, answered by the extension in each running browser. */
export interface TabSource {
  /** Tabs of every connected browser; empty when none is connected. */
  tabs(signal: AbortSignal): Promise<readonly BrowserTab[]>;
  activate(tab: BrowserTab, signal: AbortSignal): Promise<void>;
  /** 1-based position in the browser's focused window; 9 means the last tab. */
  activateNumber(browser: BrowserName, number: number, signal: AbortSignal): Promise<void>;
  close(tab: BrowserTab, signal: AbortSignal): Promise<void>;
  open(browser: BrowserName, url: string, newTab: boolean, signal: AbortSignal): Promise<void>;
  search(browser: BrowserName, query: string, signal: AbortSignal): Promise<void>;
  /**
   * Goes back or forward `count` pages in the active tab of the browser's focused window. Resolves
   * with how many pages it moved (fewer when the history runs out); rejects when it can't move.
   */
  history(
    browser: BrowserName,
    direction: HistoryDirection,
    count: number,
    signal: AbortSignal,
  ): Promise<number>;
  connected(signal: AbortSignal): Promise<readonly BrowserName[]>;
}

/** Picks the tab a spoken description means, or undefined. */
export type TabMatcher = ItemMatcher<BrowserTab>;

/** Raw requests to the extension in a browser, for operations beyond tabs. */
export interface ExtensionChannel {
  /** Asks one connected instance of `browser`; rejects if none is connected or it refuses. */
  request(browser: BrowserName, op: string, args: object, signal: AbortSignal): Promise<unknown>;
}

/** An interactive element of the focused page, numbered for the duration of one view. */
export interface PageElement {
  readonly ref: number;
  /** "button", "link", "textbox", "checkbox", "combobox"… */
  readonly role: string;
  readonly name: string;
  /** Current value of a field, a select's chosen option. Never a password's. */
  readonly value?: string | undefined;
}

/** '[12] button "Play"' or '[14] textbox "Search" = "jazz"': one line of the planner's view. */
export function formatPageElement({ ref, role, name, value }: PageElement): string {
  const quoted = (text: string) => `"${text.replaceAll('"', "'")}"`;
  return `[${ref}] ${role} ${quoted(name)}${value ? ` = ${quoted(value)}` : ""}`;
}

/** What a ref-based page action does to its element. */
export type PageAction =
  | { readonly kind: "click"; readonly ref: number }
  | { readonly kind: "focus"; readonly ref: number }
  /** Replaces a text field's content, leaving it focused. */
  | { readonly kind: "fill"; readonly ref: number; readonly text: string }
  /** Picks an option of a select by its text or value. */
  | { readonly kind: "select"; readonly ref: number; readonly option: string }
  /** Scrolls the element, or the nearest scrollable box around it. `amount` is in wheel clicks. */
  | {
      readonly kind: "scroll";
      readonly ref: number;
      readonly direction: "left" | "right" | "up" | "down";
      readonly amount: number;
    };

export function describePageAction(action: PageAction): string {
  const at = `[${action.ref}]`;
  switch (action.kind) {
    case "click":
      return `click ${at}`;
    case "focus":
      return `focus ${at}`;
    case "fill":
      return `type into ${at} "${action.text}"`;
    case "select":
      return `select "${action.option}" in ${at}`;
    case "scroll":
      return `scroll ${action.direction} ${action.amount} at ${at}`;
  }
}

/** The ref no longer names an element: the page changed since the view it came from. */
export class StaleRefError extends Error {
  constructor(ref: number) {
    super(`page element [${ref}] is gone or the page changed; look at the page again`);
    this.name = "StaleRefError";
  }
}

/** Control of the page in a browser's focused window (by element number or by name). */
export interface PageControl {
  /** True if pages in this browser can be controlled. */
  handles(browser: BrowserName): boolean;
  /** Clicks the element best matching `target`; resolves false if none matches. */
  click(browser: BrowserName, target: string, signal: AbortSignal): Promise<boolean>;
  /**
   * The page's interactive elements as numbered view lines (see formatPageElement), on-screen
   * ones first. This starts a new view: refs of the previous view stop being valid.
   */
  elements(browser: BrowserName, signal: AbortSignal, limit?: number): Promise<readonly string[]>;
  /** Acts on an element of the latest view; rejects with StaleRefError or a plain reason. */
  act(browser: BrowserName, action: PageAction, signal: AbortSignal): Promise<void>;
}

/** The window-manager class of each browser, as i3 and Sway report it. */
export function browserOfApp(app: string): BrowserName | undefined {
  const name = app.toLowerCase();
  if (name.includes("firefox") || name === "navigator") return "firefox";
  if (name.includes("chromium") || name.includes("chrome")) return "chromium";
  return undefined;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** Everything browser-related the actions and rules use. */
export interface BrowserServices {
  readonly tabs: TabSource;
  /** Text, then meaning: for switching, where a wrong guess costs nothing. */
  readonly matcher: TabMatcher;
  /** Text only: for closing, where a wrong guess loses a tab. */
  readonly strictMatcher: TabMatcher;
  readonly page: PageControl;
}

export const NO_PAGE: PageControl = {
  handles: () => false,
  click: async () => false,
  elements: async () => [],
  act: async () => {
    throw new Error("no page control for this browser");
  },
};
