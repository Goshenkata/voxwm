/** Helpers for the tab actions: which browser to use, and bringing a tab's window forward. */
import type { Desktop } from "../desktop/types.ts";
import { wmCommands } from "../desktop/wm-commands.ts";
import type { DesktopSnapshot } from "../intent/types.ts";
import { type BrowserName, type BrowserServices, type BrowserTab, browserOfApp } from "./types.ts";

/** The focused window's browser if it is connected, else the first connected one. */
export async function pickBrowser(
  browser: BrowserServices,
  snapshot: DesktopSnapshot,
  signal: AbortSignal,
): Promise<BrowserName | undefined> {
  const connected = await browser.tabs.connected(signal);
  const focused = snapshot.focused && browserOfApp(snapshot.focused.app);
  return focused && connected.includes(focused) ? focused : connected[0];
}

/** "github.com/x" → "https://github.com/x"; keeps an explicit scheme. */
export function normalizeUrl(text: string): string {
  const url = text.trim().replace(/[.,;!?]+$/, "");
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * After a tab is activated its window's title becomes the tab's title; focus that window, since
 * i3 and Sway may only mark a window urgent when the browser asks for focus itself.
 */
export async function focusTabWindow(
  tab: BrowserTab,
  desktop: Desktop,
  signal: AbortSignal,
): Promise<void> {
  const title = tab.title.trim().toLowerCase();
  if (!title) return;
  for (let attempt = 0; attempt < 5; attempt++) {
    const windows = await desktop.wm.windows(signal);
    const window = windows.find(
      (w) => browserOfApp(w.app) === tab.browser && w.title.toLowerCase().startsWith(title),
    );
    if (window) {
      if (!window.focused) await desktop.wm.command(wmCommands.focusWindow(window.id), signal);
      return;
    }
    await pause(40);
  }
}

/** The tab a description means, or an error that says so. */
export async function findTab(
  browser: BrowserServices,
  description: string,
  signal: AbortSignal,
  { strict = false }: { strict?: boolean } = {},
): Promise<BrowserTab> {
  const tabs = await browser.tabs.tabs(signal);
  if (tabs.length === 0) throw new Error("no browser is connected to voxwm");
  const tab = await (strict ? browser.strictMatcher : browser.matcher).find(
    description,
    tabs,
    signal,
  );
  if (!tab) throw new Error(`no tab matches "${description}"`);
  return tab;
}
