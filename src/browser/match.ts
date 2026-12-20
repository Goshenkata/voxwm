/**
 * Finding the tab a spoken description means, cheapest first: fuzzy text matching on titles and
 * site names (under a millisecond), then embedding similarity for descriptions that share no
 * words with the title ("my email" → "Inbox – Gmail").
 */
import Fuse from "fuse.js";
import type { OllamaClient } from "../llm/ollama.ts";
import { type BrowserTab, hostOf, type TabMatcher } from "./types.ts";

export type { TabMatcher };

/** "the github tab" → "github". */
export function cleanTabQuery(query: string): string {
  return query
    .toLowerCase()
    .replace(/^(?:the|my|a|that|this)\s+/, "")
    .replace(/\s+(?:tab|page|website|site|one)$/, "")
    .trim();
}

/** Among near-equal matches, the tab in the window you used last. */
function preferFocused<T extends { tab: BrowserTab; score: number }>(
  ranked: readonly T[],
  slack: number,
): T | undefined {
  const best = ranked[0];
  if (!best) return undefined;
  const close = ranked.filter((r) => Math.abs(r.score - best.score) <= slack);
  return close.find((r) => r.tab.windowFocused) ?? best;
}

export class FuzzyTabMatcher implements TabMatcher {
  readonly #threshold: number;

  /** `threshold`: 0 is an exact match, 1 matches anything. */
  constructor(threshold: number) {
    this.#threshold = threshold;
  }

  async find(query: string, tabs: readonly BrowserTab[]): Promise<BrowserTab | undefined> {
    const q = cleanTabQuery(query);
    if (!q) return undefined;
    const fuse = new Fuse(
      tabs.map((tab) => ({ tab, title: tab.title, host: hostOf(tab.url) })),
      {
        keys: [
          { name: "title", weight: 0.7 },
          { name: "host", weight: 0.3 },
        ],
        includeScore: true,
        ignoreLocation: true,
        ignoreDiacritics: true,
        threshold: this.#threshold,
      },
    );
    const ranked = fuse.search(q).map((r) => ({ tab: r.item.tab, score: r.score ?? 1 }));
    return preferFocused(ranked, 0.02)?.tab;
  }
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export interface EmbeddingOptions {
  readonly model: string;
  readonly minSimilarity: number;
  /** How far the best tab must be ahead of the next one, so a vague query picks nothing. */
  readonly minMargin: number;
  readonly timeoutMs: number;
}

/** Ranks tabs by embedding similarity; tab vectors are cached by title and site. */
export class EmbeddingTabMatcher implements TabMatcher {
  readonly #client: OllamaClient;
  readonly #options: EmbeddingOptions;
  readonly #cache = new Map<string, number[]>();

  constructor(client: OllamaClient, options: EmbeddingOptions) {
    this.#client = client;
    this.#options = options;
  }

  /** EmbeddingGemma's retrieval prompts; other models just see the plain text after them. */
  static document(tab: BrowserTab): string {
    return `title: ${tab.title || "none"} | text: ${hostOf(tab.url)}`;
  }

  static query(query: string): string {
    return `task: search result | query: ${query}`;
  }

  async scores(
    query: string,
    tabs: readonly BrowserTab[],
    signal: AbortSignal,
  ): Promise<{ tab: BrowserTab; score: number }[]> {
    const docs = tabs.map(EmbeddingTabMatcher.document);
    const missing = [...new Set(docs.filter((d) => !this.#cache.has(d)))];
    const { model, timeoutMs } = this.#options;
    const [queryVector, ...vectors] = await this.#client.embed(
      model,
      [EmbeddingTabMatcher.query(cleanTabQuery(query)), ...missing],
      { signal, timeoutMs },
    );
    missing.forEach((doc, i) => {
      const vector = vectors[i];
      if (vector) this.#cache.set(doc, vector);
    });
    if (this.#cache.size > 2_000) this.#cache.clear(); // titles change; keep it bounded
    return tabs
      .map((tab, i) => ({
        tab,
        score: cosine(queryVector ?? [], this.#cache.get(docs[i] ?? "") ?? []),
      }))
      .sort((a, b) => b.score - a.score);
  }

  async find(
    query: string,
    tabs: readonly BrowserTab[],
    signal: AbortSignal,
  ): Promise<BrowserTab | undefined> {
    if (tabs.length === 0) return undefined;
    const ranked = await this.scores(query, tabs, signal);
    const [first, second] = ranked;
    if (!first || first.score < this.#options.minSimilarity) return undefined;
    if (second && first.score - second.score < this.#options.minMargin) return undefined;
    return first.tab;
  }
}

/** The first matcher that finds a tab wins. */
export class ChainTabMatcher implements TabMatcher {
  readonly #matchers: readonly TabMatcher[];

  constructor(matchers: readonly TabMatcher[]) {
    this.#matchers = matchers;
  }

  async find(
    query: string,
    tabs: readonly BrowserTab[],
    signal: AbortSignal,
  ): Promise<BrowserTab | undefined> {
    for (const matcher of this.#matchers) {
      const tab = await matcher.find(query, tabs, signal);
      if (tab) return tab;
    }
    return undefined;
  }
}
