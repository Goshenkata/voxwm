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

/** Control of the page in a browser's focused window (clicks by element name). */
export interface PageControl {
  /** True if pages in this browser can be controlled. */
  handles(browser: BrowserName): boolean;
  /** Clicks the element best matching `target`; resolves false if none matches. */
  click(browser: BrowserName, target: string, signal: AbortSignal): Promise<boolean>;
  /** Names of the visible links, buttons and fields, for the planner. */
  elements(browser: BrowserName, signal: AbortSignal): Promise<readonly string[]>;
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
};
