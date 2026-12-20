/**
 * Page control through the voxwm extension (Firefox): the extension runs a small script in the
 * active tab that lists its controls or clicks one by name. Pages the extension may not touch
 * (about: pages, the add-on store) count as "nothing to click", so the click falls back to vision.
 */
import { z } from "zod";
import { cleanTarget } from "./page.ts";
import type { BrowserName, ExtensionChannel, PageControl } from "./types.ts";

const MAX_ELEMENTS = 60;

export class ExtensionPageControl implements PageControl {
  readonly #channel: ExtensionChannel;
  readonly #browsers: ReadonlySet<BrowserName>;

  /** @param browsers the browsers whose extension build has page access */
  constructor(channel: ExtensionChannel, browsers: readonly BrowserName[]) {
    this.#channel = channel;
    this.#browsers = new Set(browsers);
  }

  handles(browser: BrowserName): boolean {
    return this.#browsers.has(browser);
  }

  async click(browser: BrowserName, target: string, signal: AbortSignal): Promise<boolean> {
    const name = cleanTarget(target);
    if (!name) return false;
    try {
      const clicked = await this.#channel.request(browser, "pageClick", { target: name }, signal);
      return z.string().nullable().parse(clicked) !== null;
    } catch (error) {
      if (signal.aborted) throw error;
      return false; // a page the extension can't script
    }
  }

  async elements(browser: BrowserName, signal: AbortSignal): Promise<readonly string[]> {
    const lines = await this.#channel
      .request(browser, "pageElements", { limit: MAX_ELEMENTS }, signal)
      .catch(() => []);
    const parsed = z.array(z.string()).safeParse(lines);
    return parsed.success ? parsed.data.slice(0, MAX_ELEMENTS) : [];
  }
}

/** Each browser's pages go to the first control that handles that browser. */
export class RoutedPageControl implements PageControl {
  readonly #controls: readonly PageControl[];

  constructor(controls: readonly PageControl[]) {
    this.#controls = controls;
  }

  #for(browser: BrowserName): PageControl | undefined {
    return this.#controls.find((c) => c.handles(browser));
  }

  handles(browser: BrowserName): boolean {
    return this.#for(browser) !== undefined;
  }

  click(browser: BrowserName, target: string, signal: AbortSignal): Promise<boolean> {
    return this.#for(browser)?.click(browser, target, signal) ?? Promise.resolve(false);
  }

  elements(browser: BrowserName, signal: AbortSignal): Promise<readonly string[]> {
    return this.#for(browser)?.elements(browser, signal) ?? Promise.resolve([]);
  }
}
