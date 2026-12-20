/**
 * Finding the named item a spoken description means, cheapest first: fuzzy text matching
 * (Fuse.js, under a millisecond), then embedding similarity (Ollama) for descriptions that share
 * no words with the name. Shared by browser tabs and agent sessions.
 */
import Fuse from "fuse.js";

/** Tie-breaker among near-equal matches; higher wins (boolean true = 1, false = 0). */
export type Preference<T> = (item: T) => boolean | number;

/** Picks the item a spoken description means, or undefined. */
export interface ItemMatcher<T> {
  find(
    query: string,
    items: readonly T[],
    signal: AbortSignal,
    prefer?: Preference<T>,
  ): Promise<T | undefined>;
}

/** An embedding provider (Ollama's /api/embed in production, faked in tests). */
export interface Embedder {
  embed(
    model: string,
    input: readonly string[],
    options: { readonly signal?: AbortSignal; readonly timeoutMs: number },
  ): Promise<number[][]>;
}

export interface FuzzyField<T> {
  readonly name: string;
  readonly weight: number;
  readonly get: (item: T) => string;
}

export interface FuzzyOptions<T> {
  /** 0 is an exact match, 1 matches anything. */
  readonly threshold: number;
  readonly fields: readonly FuzzyField<T>[];
  readonly cleanQuery?: (query: string) => string;
  /** Default tie-breaker among matches within `tieSlack` of the best score. */
  readonly prefer?: Preference<T>;
  readonly tieSlack?: number;
}

const toRank = <T>(prefer: Preference<T>, item: T): number => {
  const value = prefer(item);
  return typeof value === "number" ? value : value ? 1 : 0;
};

function pickPreferred<T>(
  ranked: readonly { item: T; score: number }[],
  prefer: Preference<T> | undefined,
  slack: number,
): T | undefined {
  const best = ranked[0];
  if (!best) return undefined;
  if (!prefer) return best.item;
  const close = ranked.filter((r) => Math.abs(r.score - best.score) <= slack);
  let winner = close[0] ?? best;
  let winnerRank = toRank(prefer, winner.item);
  for (const candidate of close.slice(1)) {
    const rank = toRank(prefer, candidate.item);
    if (rank > winnerRank) {
      winner = candidate;
      winnerRank = rank;
    }
  }
  return winner.item;
}

export class FuzzyItemMatcher<T> implements ItemMatcher<T> {
  readonly #options: FuzzyOptions<T>;

  constructor(options: FuzzyOptions<T>) {
    this.#options = options;
  }

  async find(
    query: string,
    items: readonly T[],
    _signal?: AbortSignal,
    prefer?: Preference<T>,
  ): Promise<T | undefined> {
    const q = this.#options.cleanQuery
      ? this.#options.cleanQuery(query)
      : query.trim().toLowerCase();
    if (!q || items.length === 0) return undefined;
    const records = items.map((item) => {
      const record: Record<string, unknown> = { item };
      for (const field of this.#options.fields) record[field.name] = field.get(item);
      return record;
    });
    const fuse = new Fuse(records, {
      keys: this.#options.fields.map((f) => ({ name: f.name, weight: f.weight })),
      includeScore: true,
      ignoreLocation: true,
      ignoreDiacritics: true,
      threshold: this.#options.threshold,
    });
    const ranked = fuse.search(q).map((r) => ({ item: r.item.item as T, score: r.score ?? 1 }));
    return pickPreferred(ranked, prefer ?? this.#options.prefer, this.#options.tieSlack ?? 0.02);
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
  /** How far the best item must be ahead of the next one, so a vague query picks nothing. */
  readonly minMargin: number;
  readonly timeoutMs: number;
}

export interface EmbeddingAdapter<T> {
  /** Text embedded for an item (also the cache key). */
  readonly document: (item: T) => string;
  readonly cleanQuery?: (query: string) => string;
}

const EMBEDDING_TIE_SLACK = 0.02;

/** Ranks items by embedding similarity; item vectors are cached by document text. */
export class EmbeddingItemMatcher<T> implements ItemMatcher<T> {
  readonly #client: Embedder;
  readonly #options: EmbeddingOptions;
  readonly #adapter: EmbeddingAdapter<T>;
  readonly #cache = new Map<string, number[]>();

  constructor(client: Embedder, options: EmbeddingOptions, adapter: EmbeddingAdapter<T>) {
    this.#client = client;
    this.#options = options;
    this.#adapter = adapter;
  }

  /** EmbeddingGemma's retrieval query prompt; other models see the plain text after it. */
  static query(query: string): string {
    return `task: search result | query: ${query}`;
  }

  async scores(
    query: string,
    items: readonly T[],
    signal: AbortSignal,
  ): Promise<{ item: T; score: number }[]> {
    const cleaned = this.#adapter.cleanQuery
      ? this.#adapter.cleanQuery(query)
      : query.trim().toLowerCase();
    const docs = items.map(this.#adapter.document);
    const missing = [...new Set(docs.filter((d) => !this.#cache.has(d)))];
    const { model, timeoutMs } = this.#options;
    const [queryVector, ...vectors] = await this.#client.embed(
      model,
      [EmbeddingItemMatcher.query(cleaned), ...missing],
      { signal, timeoutMs },
    );
    missing.forEach((doc, i) => {
      const vector = vectors[i];
      if (vector) this.#cache.set(doc, vector);
    });
    if (this.#cache.size > 2_000) this.#cache.clear(); // names change; keep it bounded
    return items
      .map((item, i) => ({
        item,
        score: cosine(queryVector ?? [], this.#cache.get(docs[i] ?? "") ?? []),
      }))
      .sort((a, b) => b.score - a.score);
  }

  async find(
    query: string,
    items: readonly T[],
    signal: AbortSignal,
    prefer?: Preference<T>,
  ): Promise<T | undefined> {
    if (items.length === 0) return undefined;
    const cleaned = this.#adapter.cleanQuery
      ? this.#adapter.cleanQuery(query)
      : query.trim().toLowerCase();
    if (!cleaned) return undefined;
    const ranked = await this.scores(query, items, signal);
    const [first, second] = ranked;
    if (!first || first.score < this.#options.minSimilarity) return undefined;
    if (prefer && second && first.score - second.score <= EMBEDDING_TIE_SLACK) {
      // Near-tied top matches (e.g. identical titles across providers): break the tie only if
      // preference picks a unique winner and every non-tied runner-up is below minMargin.
      const next = ranked.find((r) => first.score - r.score > EMBEDDING_TIE_SLACK);
      if (next && first.score - next.score < this.#options.minMargin) return undefined;
      const tied = ranked
        .filter((r) => first.score - r.score <= EMBEDDING_TIE_SLACK)
        .map((r) => ({ item: r.item, rank: toRank(prefer, r.item) }))
        .sort((a, b) => b.rank - a.rank);
      if (tied[0] && tied[1] && tied[0].rank > tied[1].rank) return tied[0].item;
      return undefined;
    }
    if (second && first.score - second.score < this.#options.minMargin) return undefined;
    return first.item;
  }
}

/** The first matcher that finds an item wins. */
export class ChainItemMatcher<T> implements ItemMatcher<T> {
  readonly #matchers: readonly ItemMatcher<T>[];

  constructor(matchers: readonly ItemMatcher<T>[]) {
    this.#matchers = matchers;
  }

  async find(
    query: string,
    items: readonly T[],
    signal: AbortSignal,
    prefer?: Preference<T>,
  ): Promise<T | undefined> {
    for (const matcher of this.#matchers) {
      const match = await matcher.find(query, items, signal, prefer);
      if (match !== undefined) return match;
    }
    return undefined;
  }
}
