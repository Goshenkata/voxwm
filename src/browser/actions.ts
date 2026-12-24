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

const BROWSER_POLL_MS = 100;

/** `pickBrowser`, waiting up to `timeoutMs` for one that is still starting to connect. */
export async function waitForBrowser(
  browser: BrowserServices,
  snapshot: () => Promise<DesktopSnapshot>,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<BrowserName | undefined> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const name = await pickBrowser(browser, await snapshot(), signal);
    if (name || performance.now() >= deadline) return name;
    await pauseUnless(BROWSER_POLL_MS, signal);
  }
}

/** "github.com/x" → "https://github.com/x"; keeps an explicit scheme. */
export function normalizeUrl(text: string): string {
  const url = text.trim().replace(/[.,;!?]+$/, "");
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `https://${url}`;
}

/** Where a back/forward step goes. */
export type HistoryRoute =
  /** The browser's own history through the extension; `keysIfFails` when it's the window in front. */
  | { readonly via: "extension"; readonly browser: BrowserName; readonly keysIfFails: boolean }
  /** Alt+Left / Alt+Right in the focused window. */
  | { readonly via: "keys" };

/**
 * Picks how to go back or forward. `named` is a browser the user named, or "any" for "in history"
 * or "in the browser"; undefined means the focused window.
 * - A browser in front (or the one named) goes through its extension when connected.
 * - Other apps, and a browser in front without the extension, get the usual keys.
 * - A browser named but not in front needs the extension: keys would land in the wrong window.
 */
export async function historyRoute(
  browser: BrowserServices,
  named: BrowserName | "any" | undefined,
  snapshot: DesktopSnapshot,
  signal: AbortSignal,
): Promise<HistoryRoute> {
  const focused = snapshot.focused && browserOfApp(snapshot.focused.app);
  const wanted = named === undefined || named === "any" ? focused : named;
  if (wanted) {
    const connected = await browser.tabs.connected(signal);
    if (connected.includes(wanted))
      return { via: "extension", browser: wanted, keysIfFails: wanted === focused };
    if (wanted === focused) return { via: "keys" };
    throw new Error(`${wanted} is not connected to voxwm`);
  }
  if (named === undefined) return { via: "keys" }; // not a browser: no need to ask the extension
  const [first] = await browser.tabs.connected(signal);
  if (first) return { via: "extension", browser: first, keysIfFails: false };
  throw new Error("no browser is connected to voxwm");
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

function pauseUnless(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

/** The controls on the focused browser page, or undefined when no such page is in front. */
export async function focusedPageElements(
  desktop: Desktop,
  browser: BrowserServices,
  signal: AbortSignal,
  limit?: number,
): Promise<readonly string[] | undefined> {
  const windows = await desktop.wm.windows(signal);
  const focused = windows.find((w) => w.focused);
  const name = focused ? browserOfApp(focused.app) : undefined;
  if (!name || !browser.page.handles(name)) return undefined;
  return browser.page.elements(name, signal, limit).catch(() => undefined);
}

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Waits until the focused page shows something other than `before` and has stopped changing,
 * or `timeoutMs` passes. Pages like YouTube draw their frame first and the results a second
 * later, so it waits at least `minMs` and then for `stableReads` reads in a row that agree.
 * Without a controllable page in front it just gives the last step a moment to take effect.
 */
export async function waitForPageChange(
  desktop: Desktop,
  browser: BrowserServices,
  before: readonly string[] | undefined,
  signal: AbortSignal,
  {
    timeoutMs = 8_000,
    minMs = 1_200,
    pollMs = 400,
    stableReads = 3,
    limit,
  }: {
    timeoutMs?: number;
    minMs?: number;
    pollMs?: number;
    stableReads?: number;
    limit?: number;
  } = {},
): Promise<void> {
  const started = performance.now();
  let last: readonly string[] | undefined;
  let agreeing = 0;
  while (performance.now() - started < timeoutMs) {
    await pauseUnless(pollMs, signal);
    const now = await focusedPageElements(desktop, browser, signal, limit);
    if (now === undefined) return; // no page in front: nothing to wait for
    agreeing = last !== undefined && same(now, last) ? agreeing + 1 : 1;
    last = now;
    const changed = before === undefined || !same(now, before);
    const settled = agreeing >= stableReads && now.length > 0;
    if (changed && settled && performance.now() - started >= minMs) return;
  }
}
