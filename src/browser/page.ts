/**
 * Page control for Chromium through its remote debugging port, with Playwright: clicks an element
 * by its accessible name ("Sign in", "Search") instead of finding it in a screenshot. Connects to
 * the browser you already use and never closes it.
 */
import { type Browser, chromium, type Locator, type Page } from "playwright-core";
import {
  type BrowserName,
  formatPageElement,
  type PageAction,
  type PageControl,
  type PageElement,
  StaleRefError,
  type TabSource,
} from "./types.ts";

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

/** The attribute that tags the elements of the latest view with their numbers. */
export const REF_ATTRIBUTE = "data-voxwm-ref";

/**
 * Runs inside the page (serialized by Playwright, so it must be self-contained; the Firefox
 * extension has its own copy in extension/background.js). Numbers the visible interactive
 * elements, on-screen ones top to bottom first, and tags each with `data-voxwm-ref`.
 */
function tagElements({ limit, attribute }: { limit: number; attribute: string }): PageElement[] {
  const roles = [
    "button",
    "link",
    "tab",
    "menuitem",
    "checkbox",
    "radio",
    "option",
    "switch",
    "textbox",
    "searchbox",
    "combobox",
  ];
  const selector = [
    "a[href]",
    "button",
    'input:not([type="hidden"])',
    "textarea",
    "select",
    "summary",
    '[contenteditable="true"]',
    '[contenteditable=""]',
    ...roles.map((role) => `[role="${role}"]`),
  ].join(",");
  const clean = (text: unknown) =>
    String(text ?? "")
      .replace(/\s+/g, " ")
      .trim();
  const shown = (el: Element) => {
    const box = el.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return false;
    if (typeof el.checkVisibility === "function") {
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
    }
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
  };
  const onScreen = (el: Element) => {
    const box = el.getBoundingClientRect();
    return box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth;
  };
  // biome-ignore lint/performance/useDomNodeTextContent: rendered text, not hidden nodes
  const rendered = (el: HTMLElement | null | undefined) => el?.innerText ?? "";
  const nameOf = (el: HTMLElement & HTMLInputElement) => {
    const ids = el.getAttribute("aria-labelledby");
    const labelled = ids
      ?.split(/\s+/)
      .map((id) => rendered(document.getElementById(id)))
      .join(" ");
    const candidates = [
      labelled,
      el.getAttribute("aria-label"),
      ...(el.labels ? [...el.labels].map((label) => rendered(label)) : []),
      rendered(el),
      el.type === "submit" || el.type === "button" ? el.value : "",
      el.placeholder,
      el.getAttribute("title"),
      el.querySelector("img[alt]")?.getAttribute("alt"),
    ];
    return candidates.map(clean).find(Boolean) ?? "";
  };
  const roleOf = (el: HTMLElement & HTMLInputElement) => {
    const role = el.getAttribute("role");
    if (role) return role;
    if (el.tagName === "A") return "link";
    if (el.tagName === "SELECT") return "combobox";
    if (el.tagName === "TEXTAREA" || el.isContentEditable) return "textbox";
    if (el.tagName === "SUMMARY") return "button";
    if (el.tagName === "INPUT") {
      if (["submit", "button", "reset", "image"].includes(el.type)) return "button";
      if (["checkbox", "radio"].includes(el.type)) return el.type;
      return el.type === "search" ? "searchbox" : "textbox";
    }
    return el.tagName.toLowerCase();
  };
  const fieldValue = (el: HTMLElement & HTMLInputElement) => {
    if (el.tagName === "SELECT")
      return (el as unknown as HTMLSelectElement).selectedOptions[0]?.text ?? "";
    if (el.tagName === "TEXTAREA") return el.value;
    // never a password's
    const plain = ["text", "search", "email", "url", "tel", "number"];
    return el.tagName === "INPUT" && plain.includes(el.type) ? el.value : "";
  };
  const items = [...document.querySelectorAll<HTMLElement & HTMLInputElement>(selector)]
    .filter(shown)
    .map((el) => ({ el, top: el.getBoundingClientRect(), visible: onScreen(el) }));
  // Top to bottom, left to right within a row (items whose tops are within a few pixels).
  const rows: (typeof items)[] = [];
  for (const item of items.filter((i) => i.visible).sort((a, b) => a.top.top - b.top.top)) {
    const row = rows.at(-1);
    if (row?.[0] && item.top.top - row[0].top.top < 12) row.push(item);
    else rows.push([item]);
  }
  const ordered = [
    ...rows.flatMap((row) => row.sort((a, b) => a.top.left - b.top.left)),
    ...items.filter((i) => !i.visible),
  ];
  const isBadge = (text: string) =>
    /^(?:\d+:\d+(?::\d+)?|live|shorts|now playing|keep hovering to play)$/i.test(text);
  const linkHref = (el: Element) => {
    if (el.tagName !== "A") return "";
    const raw = el.getAttribute("href");
    if (!raw || raw.startsWith("#") || raw.startsWith("javascript:")) return "";
    try {
      return new URL(raw, location.href).href;
    } catch {
      return raw;
    }
  };
  const candidates = ordered
    .map(({ el }) => ({
      el,
      name: nameOf(el).slice(0, 80),
      value: clean(fieldValue(el)).slice(0, 60),
      href: linkHref(el),
    }))
    .filter((c) => c.name || c.value);
  const bestForHref = new Map<string, string>();
  for (const { href, name } of candidates) {
    if (!href || !name) continue;
    const prev = bestForHref.get(href);
    if (!prev || (isBadge(prev) && !isBadge(name)) || (!isBadge(name) && name.length > prev.length))
      bestForHref.set(href, name);
  }
  const out: PageElement[] = [];
  const keep = new Set<Element>();
  const seenHrefs = new Set<string>();
  for (const { el, name, value, href } of candidates) {
    if (href) {
      if (seenHrefs.has(href)) continue;
      const best = bestForHref.get(href);
      if (best && !isBadge(best) && isBadge(name)) continue;
      seenHrefs.add(href);
    }
    const ref = out.length + 1;
    // Only touch the page where the number changed, so repeated views don't churn the DOM.
    if (el.getAttribute(attribute) !== String(ref)) el.setAttribute(attribute, String(ref));
    keep.add(el);
    out.push({ ref, role: roleOf(el), name, value });
    if (out.length >= limit) break;
  }
  for (const old of document.querySelectorAll(`[${attribute}]`))
    if (!keep.has(old)) old.removeAttribute(attribute);
  return out;
}

/** How much of the page one wheel click moves. */
const PIXELS_PER_CLICK = 100;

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

  async elements(
    _browser: BrowserName,
    signal: AbortSignal,
    limit = 60,
  ): Promise<readonly string[]> {
    const page = await this.#activePage(signal);
    if (!page) return [];
    const items = await page.evaluate(tagElements, { limit, attribute: REF_ATTRIBUTE });
    return items.map(formatPageElement);
  }

  async act(_browser: BrowserName, action: PageAction, signal: AbortSignal): Promise<void> {
    const page = await this.#activePage(signal);
    if (!page) throw new Error("no controllable page is in front");
    const element = page.locator(`[${REF_ATTRIBUTE}="${action.ref}"]`).first();
    if ((await element.count()) === 0) throw new StaleRefError(action.ref);
    signal.throwIfAborted();
    const timeout = 3_000;
    switch (action.kind) {
      case "click":
        await element.click({ timeout });
        return;
      case "focus":
        await element.focus({ timeout });
        return;
      case "fill":
        await element.fill(action.text, { timeout }).catch((error) => {
          throw new Error(`[${action.ref}] is not a text field (${firstLine(error)})`);
        });
        await element.focus({ timeout });
        return;
      case "select": {
        const options = await element
          .evaluate((el) =>
            el instanceof HTMLSelectElement
              ? [...el.options].map((o) => ({ value: o.value, text: o.text.trim() }))
              : undefined,
          )
          .catch(() => undefined);
        if (!options) throw new Error(`[${action.ref}] is not a select`);
        const wanted = pickOption(options, action.option);
        if (!wanted)
          throw new Error(
            `no option "${action.option}" in [${action.ref}]; it has ${options.map((o) => `"${o.text}"`).join(", ")}`,
          );
        await element.selectOption({ value: wanted.value }, { timeout });
        return;
      }
      case "scroll": {
        const sign = action.direction === "up" || action.direction === "left" ? -1 : 1;
        const distance = sign * action.amount * PIXELS_PER_CLICK;
        const horizontal = action.direction === "left" || action.direction === "right";
        await element.evaluate(scrollAround, { distance, horizontal });
        return;
      }
    }
  }
}

const firstLine = (error: unknown) => String((error as Error)?.message ?? error).split("\n")[0];

/** An option of a select by exact, then partial, text or value (case-insensitive). */
export function pickOption<T extends { value: string; text: string }>(
  options: readonly T[],
  wanted: string,
): T | undefined {
  const want = wanted.trim().toLowerCase();
  const same = (o: T) => o.text.toLowerCase() === want || o.value.toLowerCase() === want;
  return (
    options.find(same) ??
    options.find((o) => o.text.toLowerCase().includes(want) || o.value.toLowerCase().includes(want))
  );
}

/** Runs in the page: scrolls `el` if it scrolls, else its nearest scrollable ancestor, else the page. */
function scrollAround(
  el: Element,
  { distance, horizontal }: { distance: number; horizontal: boolean },
) {
  const scrolls = (e: Element) => {
    const style = getComputedStyle(e);
    const overflow = horizontal ? style.overflowX : style.overflowY;
    const room = horizontal ? e.scrollWidth > e.clientWidth : e.scrollHeight > e.clientHeight;
    return room && /(auto|scroll)/.test(overflow);
  };
  let box: Element | null = el;
  while (box && box !== document.body && box !== document.documentElement && !scrolls(box))
    box = box.parentElement;
  const target = box && box !== document.body && box !== document.documentElement ? box : null;
  const options = horizontal ? { left: distance } : { top: distance };
  if (target) target.scrollBy(options);
  else window.scrollBy(options);
}
