/**
 * Finding the tab a spoken description means, cheapest first: fuzzy text matching on titles and
 * site names (under a millisecond), then embedding similarity for descriptions that share no
 * words with the title ("my email" → "Inbox – Gmail").
 */
import {
  ChainItemMatcher,
  type Embedder,
  EmbeddingItemMatcher,
  type EmbeddingOptions,
  FuzzyItemMatcher,
} from "../util/match.ts";
import { type BrowserTab, hostOf, type TabMatcher } from "./types.ts";

export type { EmbeddingOptions, TabMatcher };

/** "the github tab" → "github". */
export function cleanTabQuery(query: string): string {
  return query
    .toLowerCase()
    .replace(/^(?:the|my|a|that|this)\s+/, "")
    .replace(/\s+(?:tab|page|website|site|one)$/, "")
    .trim();
}

export class FuzzyTabMatcher implements TabMatcher {
  readonly #inner: FuzzyItemMatcher<BrowserTab>;

  /** `threshold`: 0 is an exact match, 1 matches anything. */
  constructor(threshold: number) {
    this.#inner = new FuzzyItemMatcher({
      threshold,
      fields: [
        { name: "title", weight: 0.7, get: (tab) => tab.title },
        { name: "host", weight: 0.3, get: (tab) => hostOf(tab.url) },
      ],
      cleanQuery: cleanTabQuery,
      // Among near-equal matches, the tab in the window you used last.
      prefer: (tab) => tab.windowFocused,
      tieSlack: 0.02,
    });
  }

  find(
    query: string,
    tabs: readonly BrowserTab[],
    signal?: AbortSignal,
  ): Promise<BrowserTab | undefined> {
    return this.#inner.find(query, tabs, signal);
  }
}

/** Ranks tabs by embedding similarity; tab vectors are cached by title and site. */
export class EmbeddingTabMatcher implements TabMatcher {
  readonly #inner: EmbeddingItemMatcher<BrowserTab>;

  constructor(client: Embedder, options: EmbeddingOptions) {
    this.#inner = new EmbeddingItemMatcher(client, options, {
      document: EmbeddingTabMatcher.document,
      cleanQuery: cleanTabQuery,
    });
  }

  /** EmbeddingGemma's retrieval prompts; other models just see the plain text after them. */
  static document(tab: BrowserTab): string {
    return `title: ${tab.title || "none"} | text: ${hostOf(tab.url)}`;
  }

  static query(query: string): string {
    return EmbeddingItemMatcher.query(query);
  }

  async scores(
    query: string,
    tabs: readonly BrowserTab[],
    signal: AbortSignal,
  ): Promise<{ tab: BrowserTab; score: number }[]> {
    const ranked = await this.#inner.scores(query, tabs, signal);
    return ranked.map(({ item, score }) => ({ tab: item, score }));
  }

  find(
    query: string,
    tabs: readonly BrowserTab[],
    signal: AbortSignal,
  ): Promise<BrowserTab | undefined> {
    return this.#inner.find(query, tabs, signal);
  }
}

/** The first matcher that finds a tab wins. */
export class ChainTabMatcher extends ChainItemMatcher<BrowserTab> implements TabMatcher {}
