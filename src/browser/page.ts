/**
 * Page control for Chromium through its remote debugging port, with Playwright: clicks an element
 * by its accessible name ("Sign in", "Search") instead of finding it in a screenshot. Connects to
 * the browser you already use and never closes it.
 */
import { type Browser, chromium, type Locator, type Page } from "playwright-core";
import type { BrowserName, PageControl, TabSource } from "./types.ts";

const ROLES = [
  "button",
  "link",
  "menuitem",
  "tab",
  "checkbox",
  "radio",
  "option",
  "switch",
  "textbox",
  "searchbox",
  "combobox",
] as const;

/** "the sign in button" → "sign in". */
export function cleanTarget(target: string): string {
  return target
    .trim()
    .replace(/^(?:(?:the|a|an|on)\s+)+/i, "")
    .replace(/\s+(?:button|link|field|box|input|tab|checkbox|icon|menu item|option)$/i, "")
    .replace(/^["']|["']$/g, "")
    .trim();
}

/** All the ways an element can carry this name, from exact to loose, as one locator per tier. */
function tiers(page: Page, name: string): Locator[] {
  const any = (make: (exact: boolean) => Locator[], exact: boolean) =>
    make(exact).reduce((all, next) => all.or(next));
  const named = (exact: boolean) => [
    ...ROLES.map((role) => page.getByRole(role, { name, exact })),
    page.getByLabel(name, { exact }),
    page.getByPlaceholder(name, { exact }),
    page.getByTitle(name, { exact }),
  ];
  return [any(named, true), any(named, false), page.getByText(name)];
}

async function findElement(page: Page, target: string): Promise<Locator | undefined> {
  const name = cleanTarget(target);
  if (!name) return undefined;
  for (const tier of tiers(page, name)) {
    const visible = tier.filter({ visible: true });
    if ((await visible.count()) > 0) return visible.first();
  }
  return undefined;
}

export class ChromiumPageControl implements PageControl {
  readonly #url: string;
  readonly #tabs: TabSource;
  #browser: Promise<Browser> | undefined;

  constructor(cdpUrl: string, tabs: TabSource) {
    this.#url = cdpUrl;
    this.#tabs = tabs;
  }

  handles(browser: BrowserName): boolean {
    return browser === "chromium";
  }

  #connect(): Promise<Browser> {
    if (!this.#browser) {
      const connecting = chromium.connectOverCDP(this.#url, { timeout: 4_000 });
      this.#browser = connecting;
      connecting.then(
        (browser) => browser.on("disconnected", () => (this.#browser = undefined)),
        () => (this.#browser = undefined),
      );
    }
    return this.#browser;
  }

  /** The tab in front: the extension knows which one; otherwise ask each page if it has focus. */
  async #activePage(signal: AbortSignal): Promise<Page | undefined> {
    const browser = await this.#connect();
    const pages = browser.contexts().flatMap((context) => context.pages());
    const tabs = await this.#tabs.tabs(signal).catch(() => []);
    const active = tabs.find((t) => t.browser === "chromium" && t.active && t.windowFocused);
    if (active) {
      const page = pages.find((p) => p.url() === active.url);
      if (page) return page;
    }
    for (const page of pages) {
      const focused = await page
        .evaluate(() => document.visibilityState === "visible" && document.hasFocus())
        .catch(() => false);
      if (focused) return page;
    }
    return undefined;
  }

  /** The tab in front, for other controls sharing this browser connection. */
  activePage(signal: AbortSignal): Promise<Page | undefined> {
    return this.#activePage(signal);
  }

  async click(_browser: BrowserName, target: string, signal: AbortSignal): Promise<boolean> {
    const page = await this.#activePage(signal);
    if (!page) return false;
    const element = await findElement(page, target);
    if (!element) return false;
    signal.throwIfAborted();
    await element.click({ timeout: 3_000 });
    return true;
  }

  async elements(_browser: BrowserName, signal: AbortSignal): Promise<readonly string[]> {
    const page = await this.#activePage(signal);
    if (!page) return [];
    return page
      .locator(
        'a[href], button, input:not([type="hidden"]), textarea, select, [role="button"], [role="link"], [role="tab"], [role="menuitem"]',
      )
      .evaluateAll((elements) => {
        const seen = new Set<string>();
        const out: string[] = [];
        for (const el of elements) {
          const box = el.getBoundingClientRect();
          const onScreen =
            box.width > 0 && box.height > 0 && box.bottom > 0 && box.top < window.innerHeight;
          if (!onScreen) continue;
          const input = el as HTMLInputElement;
          const name = (
            el.getAttribute("aria-label") ||
            // biome-ignore lint/performance/useDomNodeTextContent: rendered text, not hidden nodes
            (el as HTMLElement).innerText ||
            input.placeholder ||
            el.getAttribute("title") ||
            ""
          )
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 60);
          const kind =
            el.getAttribute("role") || (el.tagName === "A" ? "link" : el.tagName.toLowerCase());
          const line = `${kind}: ${name}`;
          if (name && !seen.has(line)) {
            seen.add(line);
            out.push(line);
          }
          if (out.length >= 60) break;
        }
        return out;
      });
  }
}
