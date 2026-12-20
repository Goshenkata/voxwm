/**
 * Browser windows: their tabs (through the voxwm extension) and, for the focused one, the page's
 * buttons, links and fields, so the planner can switch to a tab or click by name.
 */
import { mediaLine } from "../browser/media.ts";
import { type BrowserServices, type BrowserTab, browserOfApp, hostOf } from "../browser/types.ts";
import type { WindowInfo } from "../desktop/types.ts";
import { clip, type ViewRequest, type WindowIntegration } from "./types.ts";

export interface BrowserViewLimits {
  readonly tabsPerWindow: number;
  readonly pageItems: number;
  readonly titleLength: number;
}

const DEFAULT_LIMITS: BrowserViewLimits = { tabsPerWindow: 12, pageItems: 40, titleLength: 60 };

/** The extension's windows: tabs grouped by browser window, in tab order. */
function byWindow(tabs: readonly BrowserTab[]): BrowserTab[][] {
  const groups = new Map<string, BrowserTab[]>();
  for (const tab of tabs) {
    const key = `${tab.browser} ${tab.windowId}`;
    groups.set(key, [...(groups.get(key) ?? []), tab]);
  }
  return [...groups.values()].map((g) => g.toSorted((a, b) => a.index - b.index));
}

/**
 * Pairs window-manager windows with the extension's windows. A browser window's title is its
 * active tab's title plus the browser's name, so the longest active title that starts the window
 * title wins; a lone browser window takes a lone tab group.
 */
export function pairWindows(
  windows: readonly WindowInfo[],
  groups: readonly BrowserTab[][],
): Map<number, BrowserTab[]> {
  const pairs = new Map<number, BrowserTab[]>();
  const free = new Set(groups);
  for (const window of windows) {
    const browser = browserOfApp(window.app);
    const candidates = [...free].filter((g) => g[0]?.browser === browser);
    const titled = candidates
      .map((g) => ({ g, title: g.find((t) => t.active)?.title ?? "" }))
      .filter(({ title }) => title !== "" && window.title.startsWith(title))
      .sort((a, b) => b.title.length - a.title.length)[0]?.g;
    const match =
      titled ??
      (candidates.length === 1 &&
      windows.filter((w) => browserOfApp(w.app) === browser).length === 1
        ? candidates[0]
        : undefined);
    if (match) {
      pairs.set(window.id, match);
      free.delete(match);
    }
  }
  return pairs;
}

/** "link: Sign in" → 'page: link "Sign in"'. */
function pageLine(item: string): string {
  const colon = item.indexOf(": ");
  return colon > 0 ? `page: ${item.slice(0, colon)} "${item.slice(colon + 2)}"` : `page: ${item}`;
}

export class BrowserIntegration implements WindowIntegration {
  readonly id = "browser";
  readonly #browser: BrowserServices;
  readonly #limits: BrowserViewLimits;

  constructor(browser: BrowserServices, limits: Partial<BrowserViewLimits> = {}) {
    this.#browser = browser;
    this.#limits = { ...DEFAULT_LIMITS, ...limits };
  }

  async describe({ windows, focused, signal }: ViewRequest): Promise<Map<number, string[]>> {
    const mine = windows.filter((w) => browserOfApp(w.app) !== undefined);
    if (mine.length === 0) return new Map();
    const focusedBrowser = focused ? browserOfApp(focused.app) : undefined;
    const { tabs, page, media } = this.#browser;
    const mediaState =
      focusedBrowser && media.handles(focusedBrowser)
        ? media.state(focusedBrowser, signal).catch(() => undefined)
        : undefined;
    const [all, items] = await Promise.all([
      tabs.tabs(signal).catch(() => []),
      focusedBrowser && page.handles(focusedBrowser)
        ? page.elements(focusedBrowser, signal).catch(() => [])
        : [],
    ]);
    const { tabsPerWindow, pageItems, titleLength } = this.#limits;
    const lines = new Map<number, string[]>();
    for (const [id, group] of pairWindows(mine, byWindow(all))) {
      const shown = group.slice(0, tabsPerWindow).map((t) => {
        const host = hostOf(t.url);
        return `tab ${t.index + 1}: ${clip(t.title, titleLength)}${host ? ` (${host})` : ""}${t.active ? " [current]" : ""}`;
      });
      const more = group.length - shown.length;
      lines.set(id, more > 0 ? [...shown, `… ${more} more tabs`] : shown);
    }
    if (focused && focusedBrowser && items.length) {
      const page = items.slice(0, pageItems).map(pageLine);
      lines.set(focused.id, [...(lines.get(focused.id) ?? []), ...page]);
    }
    const state = await mediaState;
    const line = state && mediaLine(state);
    if (focused && line) lines.set(focused.id, [...(lines.get(focused.id) ?? []), line]);
    return lines;
  }
}
