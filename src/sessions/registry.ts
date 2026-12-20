/**
 * Session registry and matching: queries all enabled `SessionProvider`s in parallel (dropping slow
 * or failing ones), matches spoken descriptions via fuzzy text then embeddings (title strong, cwd
 * weak), narrows by optional `app`, and resolves duplicate titles by focus / current workspace.
 */
import { contractHome } from "../config/paths.ts";
import type { WindowInfo } from "../desktop/types.ts";
import {
  ChainItemMatcher,
  type Embedder,
  EmbeddingItemMatcher,
  type EmbeddingOptions,
  FuzzyItemMatcher,
  type Preference,
} from "../util/match.ts";
import type {
  AgentSession,
  SessionEntry,
  SessionFocusContext,
  SessionListRequest,
  SessionLookup,
  SessionMatcher,
  SessionProvider,
  SessionServices,
} from "./types.ts";

/** Longest any single provider may take before the registry goes on without it. */
const DEFAULT_PROVIDER_TIMEOUT_MS = 1_500;

const GENERIC_NOUNS = new Set(["session", "conversation", "chat"]);

const norm = (text: string) =>
  text
    .toLowerCase()
    .replace(/[-_]+/g, " ")
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** "the voice dictation session" / "conversation about the database" → "voice dictation" / "database". */
export function cleanSessionQuery(query: string): string {
  return query
    .toLowerCase()
    .replace(/^(?:the|my|a|that|this)\s+/, "")
    .replace(/^(?:session|conversation|chat)\b\s*/, "")
    .replace(/^(?:about|for|on|in|named|called)\s+/, "")
    .replace(/^(?:the|my|a|that|this)\s+/, "")
    .replace(/\s+(?:session|conversation|chat|one)$/, "")
    .trim();
}

/** Whether `app` (a provider id, kind label, or alias word) refers to `provider`. */
export function matchesProvider(provider: SessionProvider, app: string): boolean {
  const q = norm(app).replace(/\s+(?:session|conversation|chat)$/, "");
  if (!q) return true;
  const queryWords = q.split(" ").filter((w) => !GENERIC_NOUNS.has(w));
  if (queryWords.length === 0) return false;
  const candidates = [provider.id, provider.kind, ...(provider.aliases ?? [])]
    .map(norm)
    .filter(Boolean);
  for (const candidate of candidates) {
    if (candidate === q) return true;
    const words = candidate.split(" ").filter((w) => !GENERIC_NOUNS.has(w));
    if (queryWords.every((w) => words.includes(w))) return true;
  }
  return false;
}

export class FuzzySessionMatcher implements SessionMatcher {
  readonly #inner: FuzzyItemMatcher<AgentSession>;

  constructor(threshold: number) {
    this.#inner = new FuzzyItemMatcher({
      threshold,
      fields: [
        { name: "title", weight: 0.75, get: (s) => s.title },
        { name: "cwd", weight: 0.25, get: (s) => (s.cwd ? contractHome(s.cwd) : "") },
      ],
      cleanQuery: cleanSessionQuery,
    });
  }

  find(
    query: string,
    sessions: readonly AgentSession[],
    signal?: AbortSignal,
    prefer?: Preference<AgentSession>,
  ): Promise<AgentSession | undefined> {
    return this.#inner.find(query, sessions, signal, prefer);
  }
}

export class EmbeddingSessionMatcher implements SessionMatcher {
  readonly #inner: EmbeddingItemMatcher<AgentSession>;

  constructor(client: Embedder, options: EmbeddingOptions) {
    this.#inner = new EmbeddingItemMatcher(client, options, {
      document: EmbeddingSessionMatcher.document,
      cleanQuery: cleanSessionQuery,
    });
  }

  static document(session: AgentSession): string {
    const cwd = session.cwd ? contractHome(session.cwd) : "";
    return `title: ${session.title || "none"} | text: ${cwd}`;
  }

  static query(query: string): string {
    return EmbeddingItemMatcher.query(query);
  }

  async scores(
    query: string,
    sessions: readonly AgentSession[],
    signal: AbortSignal,
  ): Promise<{ session: AgentSession; score: number }[]> {
    const ranked = await this.#inner.scores(query, sessions, signal);
    return ranked.map(({ item, score }) => ({ session: item, score }));
  }

  find(
    query: string,
    sessions: readonly AgentSession[],
    signal: AbortSignal,
    prefer?: Preference<AgentSession>,
  ): Promise<AgentSession | undefined> {
    return this.#inner.find(query, sessions, signal, prefer);
  }
}

export class ChainSessionMatcher extends ChainItemMatcher<AgentSession> implements SessionMatcher {}

/** Preference ranker for tie-breaking duplicate titles: focused window > current workspace > current session. */
function windowPreference(windows: readonly WindowInfo[]): Preference<AgentSession> {
  const byId = new Map(windows.map((w) => [w.id, w]));
  const currentWorkspace = windows.find((w) => w.focused)?.workspace;
  return (session) => {
    const win = session.windowId !== undefined ? byId.get(session.windowId) : undefined;
    let rank = 0;
    if (win?.focused) rank += 4;
    if (currentWorkspace !== undefined && win?.workspace === currentWorkspace) rank += 2;
    if (session.current) rank += 1;
    return rank;
  };
}

/**
 * If `query` ends with a registered provider name (e.g. "voice dictation claude" from
 * "go to the voice dictation claude session"), splits out `{ query: "voice dictation", app: "claude" }`.
 */
function splitTrailingProvider(
  query: string,
  providers: readonly SessionProvider[],
): { readonly query: string; readonly app: string } | undefined {
  const words = cleanSessionQuery(query).split(/\s+/).filter(Boolean);
  for (const width of [2, 1]) {
    if (words.length <= width) continue;
    const suffix = words.slice(-width).join(" ");
    if (providers.some((p) => matchesProvider(p, suffix))) {
      return { query: words.slice(0, -width).join(" "), app: suffix };
    }
  }
  return undefined;
}

export const NO_SESSIONS: SessionServices = {
  list: async () => [],
  find: async () => undefined,
  switchTo: async (lookup) => {
    throw new Error(
      lookup.app ? `no ${lookup.app} session is running` : "no agent session is running",
    );
  },
};

function raceSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export class SessionRegistry implements SessionServices {
  readonly #providers: readonly SessionProvider[];
  readonly #matcher: SessionMatcher;
  readonly #timeoutMs: number;

  constructor(
    providers: readonly SessionProvider[],
    matcher: SessionMatcher,
    options: { readonly timeoutMs?: number } = {},
  ) {
    this.#providers = providers;
    this.#matcher = matcher;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  }

  async list(request: SessionListRequest): Promise<readonly SessionEntry[]> {
    if (this.#providers.length === 0) return [];
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const signal = AbortSignal.any([request.signal, timeout]);
    const results = await Promise.all(
      this.#providers.map(async (provider): Promise<readonly SessionEntry[]> => {
        try {
          const sessions = await raceSignal(
            provider.sessions({ windows: request.windows, signal }),
            signal,
          );
          return sessions.map((session) => ({ session, provider }));
        } catch {
          return [];
        }
      }),
    );
    return results.flat();
  }

  async find(
    lookup: SessionLookup,
    request: SessionListRequest,
  ): Promise<SessionEntry | undefined> {
    const entries = await this.list(request);
    return this.#matchEntries(entries, lookup, request.windows, request.signal);
  }

  async switchTo(lookup: SessionLookup, context: SessionFocusContext): Promise<AgentSession> {
    const entries = await this.list({ windows: context.windows, signal: context.signal });
    const scoped = lookup.app
      ? entries.filter((e) => matchesProvider(e.provider, lookup.app ?? ""))
      : entries;
    if (scoped.length === 0) {
      throw new Error(
        lookup.app ? `no ${lookup.app} session is running` : "no agent session is running",
      );
    }
    const match = await this.#matchEntries(
      scoped,
      lookup.app ? { query: lookup.query } : lookup,
      context.windows,
      context.signal,
      Boolean(lookup.app),
    );
    if (!match) {
      throw new Error(
        lookup.app
          ? `no ${lookup.app} session matches "${lookup.query}"`
          : `no session matches "${lookup.query}"`,
      );
    }
    await match.provider.focus(match.session, context);
    return match.session;
  }

  async #matchEntries(
    entries: readonly SessionEntry[],
    lookup: SessionLookup,
    windows: readonly WindowInfo[],
    signal: AbortSignal,
    alreadyScoped = false,
  ): Promise<SessionEntry | undefined> {
    if (entries.length === 0) return undefined;
    const prefer = windowPreference(windows);
    const findIn = async (
      pool: readonly SessionEntry[],
      query: string,
    ): Promise<SessionEntry | undefined> => {
      if (pool.length === 0) return undefined;
      const sessions = pool.map((e) => e.session);
      const matched = await this.#matcher.find(query, sessions, signal, prefer);
      return matched ? pool.find((e) => e.session === matched) : undefined;
    };

    if (lookup.app) {
      const pool = entries.filter((e) => matchesProvider(e.provider, lookup.app ?? ""));
      return findIn(pool, lookup.query);
    }

    if (!alreadyScoped) {
      const split = splitTrailingProvider(lookup.query, this.#providers);
      if (split) {
        const narrowed = await findIn(
          entries.filter((e) => matchesProvider(e.provider, split.app)),
          split.query,
        );
        if (narrowed) return narrowed;
      }
    }

    return findIn(entries, lookup.query);
  }
}
