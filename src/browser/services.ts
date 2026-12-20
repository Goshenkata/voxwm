/** Builds the browser services from the settings, and a dry-run wrapper that only logs changes. */
import { parseCombo } from "../actions/keys.ts";
import { modelUrl } from "../config/load.ts";
import { paths } from "../config/paths.ts";
import type { Config } from "../config/schema.ts";
import { OllamaClient } from "../llm/ollama.ts";
import { NativeTabSource, NO_TABS } from "./bridge.ts";
import { ExtensionPageControl, RoutedPageControl } from "./extension-page.ts";
import { ChainTabMatcher, EmbeddingTabMatcher, FuzzyTabMatcher } from "./match.ts";
import { extensionRunner, playwrightRunner, RoutedMedia, ScriptedMedia } from "./media.ts";
import { ChromiumPageControl } from "./page.ts";
import {
  type BrowserServices,
  describePageAction,
  type MediaControl,
  NO_MEDIA,
  NO_PAGE,
  type PageControl,
  type TabMatcher,
} from "./types.ts";

export function createBrowserServices(config: Config): BrowserServices {
  const settings = config.browser;
  const fuzzy = new FuzzyTabMatcher(settings.fuzzy_threshold);
  if (!settings.enabled)
    return { tabs: NO_TABS, matcher: fuzzy, strictMatcher: fuzzy, page: NO_PAGE, media: NO_MEDIA };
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
  const pages: PageControl[] = [];
  const mediaKeys = mediaKeysOf(settings.media);
  const media: MediaControl[] = [];
  if (settings.cdp_url) {
    const chromium = new ChromiumPageControl(settings.cdp_url, tabs);
    pages.push(chromium);
    media.push(new ScriptedMedia(["chromium"], playwrightRunner(chromium), mediaKeys));
  }
  // Only the Firefox build of the extension asks for page access.
  pages.push(new ExtensionPageControl(tabs, ["firefox"]));
  media.push(new ScriptedMedia(["firefox"], extensionRunner(tabs), mediaKeys));
  return {
    tabs,
    matcher: new ChainTabMatcher(matchers),
    strictMatcher: fuzzy,
    page: new RoutedPageControl(pages),
    media: new RoutedMedia(media, mediaKeys),
  };
}

function mediaKeysOf(settings: {
  next_key: string;
  previous_key: string;
  play_key: string;
}): MediaControl["keys"] {
  const next = parseCombo(settings.next_key);
  const previous = parseCombo(settings.previous_key);
  const toggle = parseCombo(settings.play_key);
  if (!next || !previous || !toggle) throw new Error("browser.media keys must be key combos");
  return { next, previous, toggle };
}

/** Reads tabs and pages for real; logs instead of switching, closing, opening, navigating or clicking. */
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
      history: async (browser, direction, count) => {
        log(`tab: ${browser} ${direction}${count > 1 ? ` ${count} pages` : ""}`);
        return count;
      },
    },
    page: {
      handles: (browser) => real.page.handles(browser),
      elements: (browser, signal, limit) => real.page.elements(browser, signal, limit),
      act: async (browser, action) => {
        log(`page: ${browser} ${describePageAction(action)}`);
      },
      click: async (browser, target) => {
        log(`page: ${browser} click "${target}"`);
        return true;
      },
    },
    media: {
      handles: (browser) => real.media.handles(browser),
      state: (browser, signal) => real.media.state(browser, signal),
      keys: real.media.keys,
      command: async (browser, op, seconds) => {
        log(`media: ${browser} ${op}${seconds === undefined ? "" : ` ${seconds}s`}`);
        return "done";
      },
    },
  };
}
