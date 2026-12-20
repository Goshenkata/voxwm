/**
 * Page control through the voxwm extension (Firefox): the extension runs a small script in the
 * active tab that lists its controls or clicks one by name. Pages the extension may not touch
 * (about: pages, the add-on store) count as "nothing to click", so the click falls back to vision.
 */
import { z } from "zod";
import { cleanTarget } from "./page.ts";
import {
  type BrowserName,
  type ExtensionChannel,
  formatPageElement,
  type PageAction,
  type PageControl,
  StaleRefError,
} from "./types.ts";

const MAX_ELEMENTS = 60;

const ElementSchema = z.object({
  ref: z.number().int(),
  role: z.string(),
  name: z.string(),
  value: z.string().optional(),
});
const ActSchema = z.object({
  ok: z.boolean(),
  stale: z.boolean().optional(),
  error: z.string().optional(),
});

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

  async elements(
    browser: BrowserName,
    signal: AbortSignal,
    limit = MAX_ELEMENTS,
  ): Promise<readonly string[]> {
    const items = await this.#channel
      .request(browser, "pageElements", { limit }, signal)
      .catch(() => []);
    const parsed = z.array(ElementSchema).safeParse(items);
    return parsed.success ? parsed.data.slice(0, limit).map(formatPageElement) : [];
  }

  async act(browser: BrowserName, action: PageAction, signal: AbortSignal): Promise<void> {
    const reply = await this.#channel.request(browser, "pageAct", { action }, signal);
    const result = ActSchema.safeParse(reply);
    if (!result.success) throw new Error("the page gave no answer");
    if (result.data.ok) return;
    if (result.data.stale) throw new StaleRefError(action.ref);
    throw new Error(result.data.error ?? "the page action failed");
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

  elements(browser: BrowserName, signal: AbortSignal, limit?: number): Promise<readonly string[]> {
    return this.#for(browser)?.elements(browser, signal, limit) ?? Promise.resolve([]);
  }

  act(browser: BrowserName, action: PageAction, signal: AbortSignal): Promise<void> {
    const control = this.#for(browser);
    return control
      ? control.act(browser, action, signal)
      : Promise.reject(new Error(`no page control for ${browser}`));
  }
}
