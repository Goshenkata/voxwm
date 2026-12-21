/**
 * Short-term cross-command memory: keeps the last few voice turns (request, actions taken,
 * focused window, and outcome) so vague follow-ups like "no, don't click that, go back",
 * "click the icon above it", or "run it again" have immediate context.
 */

export interface MemoryEntry {
  readonly at: number;
  readonly request: string;
  readonly actions: readonly string[];
  readonly outcome: "done" | "failed" | "gave_up" | "stopped";
  readonly reason?: string;
  readonly focused?: string;
}

export interface CommandMemory {
  record(entry: Omit<MemoryEntry, "at"> & { readonly at?: number }): void;
  /** Formatted one-line summaries of recent turns within the TTL, oldest first. */
  recent(now?: number): readonly string[];
  clear(): void;
}

export interface RecentMemoryOptions {
  readonly maxTurns?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

function formatEntry(entry: MemoryEntry): string {
  const where = entry.focused ? ` (in ${clip(entry.focused, 50)})` : "";
  const did = entry.actions.length ? clip(entry.actions.join(", "), 120) : "nothing";
  const status =
    entry.outcome === "done"
      ? "done"
      : `${entry.outcome}${entry.reason ? `: ${clip(entry.reason, 80)}` : ""}`;
  return `"${clip(entry.request, 100)}"${where} -> ${did} [${status}]`;
}

export class RecentCommandMemory implements CommandMemory {
  readonly #maxTurns: number;
  readonly #ttlMs: number;
  readonly #now: () => number;
  #entries: MemoryEntry[] = [];

  constructor(options: RecentMemoryOptions = {}) {
    this.#maxTurns = Math.max(0, options.maxTurns ?? 5);
    this.#ttlMs = Math.max(0, options.ttlMs ?? 180_000);
    this.#now = options.now ?? (() => Date.now());
  }

  record(entry: Omit<MemoryEntry, "at"> & { readonly at?: number }): void {
    if (this.#maxTurns === 0) return;
    const at = entry.at ?? this.#now();
    this.#prune(at);
    this.#entries.push({ ...entry, at });
    if (this.#entries.length > this.#maxTurns) {
      this.#entries = this.#entries.slice(-this.#maxTurns);
    }
  }

  recent(now = this.#now()): readonly string[] {
    if (this.#maxTurns === 0) return [];
    this.#prune(now);
    return this.#entries.map(formatEntry);
  }

  clear(): void {
    this.#entries = [];
  }

  #prune(now: number): void {
    if (this.#ttlMs <= 0) return;
    const cutoff = now - this.#ttlMs;
    this.#entries = this.#entries.filter((e) => e.at >= cutoff);
  }
}

export const NO_MEMORY: CommandMemory = {
  record: () => {},
  recent: () => [],
  clear: () => {},
};
