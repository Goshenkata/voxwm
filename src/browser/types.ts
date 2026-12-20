/** What voxwm knows about browsers: their tabs, through the voxwm extension. */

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
  connected(signal: AbortSignal): Promise<readonly BrowserName[]>;
}

/** Picks the tab a spoken description means, or undefined. */
export interface TabMatcher {
  find(
    query: string,
    tabs: readonly BrowserTab[],
    signal: AbortSignal,
  ): Promise<BrowserTab | undefined>;
}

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
