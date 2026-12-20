/** Builds the browser services from the settings, and a dry-run wrapper that only logs changes. */
import { modelUrl } from "../config/load.ts";
import { paths } from "../config/paths.ts";
import type { Config } from "../config/schema.ts";
import { OllamaClient } from "../llm/ollama.ts";
import { NativeTabSource, NO_TABS } from "./bridge.ts";
import { ChainTabMatcher, EmbeddingTabMatcher, FuzzyTabMatcher } from "./match.ts";
import { ChromiumPageControl } from "./page.ts";
import { type BrowserServices, NO_PAGE, type TabMatcher } from "./types.ts";

export function createBrowserServices(config: Config): BrowserServices {
  const settings = config.browser;
  const fuzzy = new FuzzyTabMatcher(settings.fuzzy_threshold);
  if (!settings.enabled)
    return { tabs: NO_TABS, matcher: fuzzy, strictMatcher: fuzzy, page: NO_PAGE };
  const matchers: TabMatcher[] = [fuzzy];
  if (settings.embedding) {
    const client = new OllamaClient(modelUrl(settings.embedding, config), config.ollama.keep_alive);
    matchers.push(
      new EmbeddingTabMatcher(client, {
        model: settings.embedding.model,
        minSimilarity: settings.embedding.min_similarity,
        minMargin: settings.embedding.min_margin,
        timeoutMs: settings.embedding.timeout_ms,
      }),
    );
  }
  const tabs = new NativeTabSource(paths.browserSocketDir());
  return {
    tabs,
    matcher: new ChainTabMatcher(matchers),
    strictMatcher: fuzzy,
    page: settings.cdp_url ? new ChromiumPageControl(settings.cdp_url, tabs) : NO_PAGE,
  };
}

/** Reads tabs and pages for real; logs instead of switching, closing, opening or clicking. */
export function dryRunBrowser(real: BrowserServices, log: (line: string) => void): BrowserServices {
  const note = (line: string) => async () => log(line);
  return {
    matcher: real.matcher,
    strictMatcher: real.strictMatcher,
    tabs: {
      tabs: (signal) => real.tabs.tabs(signal),
      connected: (signal) => real.tabs.connected(signal),
      activate: (tab) => note(`tab: activate ${tab.browser} "${tab.title}"`)(),
      activateNumber: (browser, number) => note(`tab: ${browser} tab ${number}`)(),
      close: (tab) => note(`tab: close ${tab.browser} "${tab.title}"`)(),
      open: (browser, url, newTab) =>
        note(`tab: ${browser} open ${url}${newTab ? " (new tab)" : ""}`)(),
      search: (browser, query) => note(`tab: ${browser} search "${query}"`)(),
    },
    page: {
      handles: (app) => real.page.handles(app),
      elements: (signal) => real.page.elements(signal),
      click: async (target) => {
        log(`page: click "${target}"`);
        return true;
      },
    },
  };
}
