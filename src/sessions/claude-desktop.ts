/**
 * Claude Desktop session provider: reads local Code session metadata from
 * `<configDir>/claude-code-sessions/<account>/<org>/local_*.json` (discovered via
 * `os-entry-points.json` with a UUID directory-scan fallback, skipping `archived-sessions.idx`,
 * archived records, non-`ccd` records, and files > 10 MiB), overlays live process status from
 * `~/.claude/sessions/*.json`, identifies the active session, and switches sessions via the
 * `claude://code/continue` deep link plus WM focus.
 *
 * Security: never reads `config.json`, `Cookies`, `Local Storage`, `*.key`, or message contents.
 */
import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { wmCommands } from "../desktop/wm-commands.ts";
import {
  type ClaudeSessionRecord,
  type ClaudeSessionSource,
  findClaudeDesktopWindow,
} from "./claude.ts";
import type {
  AgentSession,
  SessionFocusContext,
  SessionListRequest,
  SessionProvider,
} from "./types.ts";

const execFileAsync = promisify(execFile);

export const CLAUDE_LOCAL_SESSION_ID_RE = /^local_[A-Za-z0-9-]{1,64}$/;

const UUID_RE = /^[0-9a-f-]{36}$/i;
const MAX_SESSION_BYTES = 10 * 1024 * 1024;
const DEFAULT_LIMIT = 8;
const DEFAULT_LOAD_TIMEOUT_MS = 1_500;
const OPENER_TIMEOUT_MS = 5_000;

const OsEntryPointsSchema = z.object({
  account: z.string().regex(UUID_RE),
  org: z.string().regex(UUID_RE),
  dataDir: z.string().optional(),
});

const ArchivedIndexSchema = z.object({
  v: z.literal(1),
  archived: z.array(z.string()),
});

const LocalSessionFileSchema = z.object({
  sessionId: z.string().regex(CLAUDE_LOCAL_SESSION_ID_RE),
  cliSessionId: z.string().nullish(),
  title: z.string().nullish(),
  originCwd: z.string().nullish(),
  cwd: z.string().nullish(),
  isArchived: z.boolean().nullish(),
  isStarred: z.boolean().nullish(),
  lastActivityAt: z.number().finite().nullish(),
  lastFocusedAt: z.number().finite().nullish(),
  recordKind: z.unknown().optional(),
  processName: z.unknown().optional(),
  sourceSessionDir: z.unknown().optional(),
});

export interface ClaudeDesktopLocalRecord {
  readonly sessionId: string;
  readonly cliSessionId?: string | undefined;
  readonly title: string;
  readonly cwd?: string | undefined;
  readonly pinned: boolean;
  readonly lastActivityAt: number;
  readonly lastFocusedAt?: number | undefined;
}

/** Lists local Claude Desktop Code session metadata; replaced with a fake in tests. */
export interface ClaudeDesktopStore {
  sessions(signal: AbortSignal): Promise<readonly ClaudeDesktopLocalRecord[]>;
}

/** Launches a `claude://` deep link in Claude Desktop; replaced with a fake in tests. */
export interface ClaudeDesktopOpener {
  open(url: string, signal: AbortSignal): Promise<void>;
}

/** Invokes `claude-desktop <url>` directly to hand off a deep link via Electron's SingletonSocket. */
export class ExecClaudeDesktopOpener implements ClaudeDesktopOpener {
  readonly #command: string;

  constructor(command = "claude-desktop") {
    this.#command = command;
  }

  async open(url: string, signal: AbortSignal): Promise<void> {
    await execFileAsync(this.#command, [url], { signal, timeout: OPENER_TIMEOUT_MS });
  }
}

/** Builds the official Claude Desktop deep link to focus/open a local Code session. */
export function claudeDesktopContinueUrl(sessionId: string): string {
  if (!CLAUDE_LOCAL_SESSION_ID_RE.test(sessionId)) {
    throw new Error(`invalid Claude Desktop session id: "${sessionId}"`);
  }
  return `claude://code/continue?session=${sessionId}&source=gnome_search`;
}

/**
 * Matches Claude Desktop's window title (`"<Title> — Claude"`, `"<Title> - Claude"`, or bare
 * `"Claude"`) against a session title.
 */
export function matchesClaudeDesktopTitle(windowTitle: string, sessionTitle: string): boolean {
  const target = sessionTitle.trim();
  if (!target) return false;
  const stripped = windowTitle
    .trim()
    .replace(/\s*[—–-]\s*Claude$/i, "")
    .trim();
  if (!stripped || stripped.toLowerCase() === "claude") return false;
  return stripped.toLowerCase() === target.toLowerCase();
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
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

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Reads local Claude Desktop session metadata files from `<configDir>/claude-code-sessions/`. */
export class FileClaudeDesktopStore implements ClaudeDesktopStore {
  readonly #configDir: string;
  readonly #ttlMs: number;
  #cached:
    | { readonly at: number; readonly records: readonly ClaudeDesktopLocalRecord[] }
    | undefined;
  #pending: Promise<readonly ClaudeDesktopLocalRecord[]> | undefined;

  constructor(configDir: string, options: { readonly cacheTtlMs?: number } = {}) {
    this.#configDir = configDir;
    this.#ttlMs = options.cacheTtlMs ?? 0;
  }

  async sessions(signal: AbortSignal): Promise<readonly ClaudeDesktopLocalRecord[]> {
    signal.throwIfAborted();
    if (this.#ttlMs <= 0) return this.#load(signal);
    if (this.#cached && performance.now() - this.#cached.at < this.#ttlMs) {
      return this.#cached.records;
    }
    if (!this.#pending) {
      let pending: Promise<readonly ClaudeDesktopLocalRecord[]> | undefined;
      const tracked = this.#load(AbortSignal.timeout(DEFAULT_LOAD_TIMEOUT_MS)).then(
        (records) => {
          this.#cached = { at: performance.now(), records };
          if (this.#pending === pending) this.#pending = undefined;
          return records;
        },
        (error) => {
          if (this.#pending === pending) this.#pending = undefined;
          throw error;
        },
      );
      tracked.catch(() => {});
      pending = tracked;
      this.#pending = tracked;
    }
    return raceAbort(this.#pending, signal);
  }

  async #resolveSessionDirs(signal: AbortSignal): Promise<readonly string[]> {
    signal.throwIfAborted();
    try {
      const raw = await readFile(join(this.#configDir, "os-entry-points.json"), {
        encoding: "utf8",
        signal,
      });
      const parsed = OsEntryPointsSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        const { account, org, dataDir } = parsed.data;
        const trimmedDataDir = dataDir?.trim();
        const primaryRoot = trimmedDataDir || this.#configDir;
        const primary = join(primaryRoot, "claude-code-sessions", account, org);
        if (await isDirectory(primary)) return [primary];
        if (trimmedDataDir && trimmedDataDir !== this.#configDir) {
          const fallback = join(this.#configDir, "claude-code-sessions", account, org);
          if (await isDirectory(fallback)) return [fallback];
        }
        // Stale os-entry-points.json pointing to a removed directory: fall through to scan.
      }
    } catch (error) {
      if (signal.aborted) throw error;
    }

    // Fallback: scan <configDir>/claude-code-sessions/<uuid>/<uuid>/ without touching config.json.
    signal.throwIfAborted();
    const sessionsRoot = join(this.#configDir, "claude-code-sessions");
    let accounts: { name: string; isDirectory(): boolean }[];
    try {
      accounts = await readdir(sessionsRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const dirs: string[] = [];
    for (const acc of accounts) {
      signal.throwIfAborted();
      if (!acc.isDirectory() || !UUID_RE.test(acc.name)) continue;
      const accPath = join(sessionsRoot, acc.name);
      let orgs: { name: string; isDirectory(): boolean }[];
      try {
        orgs = await readdir(accPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const org of orgs) {
        if (org.isDirectory() && UUID_RE.test(org.name)) {
          dirs.push(join(accPath, org.name));
        }
      }
    }
    return dirs;
  }

  async #readArchivedHint(dir: string, signal: AbortSignal): Promise<ReadonlySet<string>> {
    try {
      const raw = await readFile(join(dir, "archived-sessions.idx"), {
        encoding: "utf8",
        signal,
      });
      const parsed = ArchivedIndexSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return new Set();
      return new Set(parsed.data.archived);
    } catch (error) {
      if (signal.aborted) throw error;
      return new Set();
    }
  }

  async #readSessionFile(
    fullPath: string,
    signal: AbortSignal,
  ): Promise<ClaudeDesktopLocalRecord | undefined> {
    try {
      signal.throwIfAborted();
      const st = await stat(fullPath);
      if (st.size > MAX_SESSION_BYTES) return undefined;
      const raw = await readFile(fullPath, { encoding: "utf8", signal });
      const rawJson: unknown = JSON.parse(raw);
      if (typeof rawJson !== "object" || rawJson === null || Array.isArray(rawJson)) {
        return undefined;
      }
      const parsed = LocalSessionFileSchema.safeParse(rawJson);
      if (!parsed.success) return undefined;
      const data = parsed.data;
      if (data.isArchived === true) return undefined;
      const isCcd = Object.hasOwn(rawJson, "recordKind")
        ? data.recordKind === "ccd"
        : typeof data.processName !== "string" && typeof data.sourceSessionDir !== "string";
      if (!isCcd) return undefined;

      const cliSessionId = data.cliSessionId?.trim() || undefined;
      const cwd = data.originCwd?.trim() || data.cwd?.trim() || undefined;
      const title = data.title?.trim() || "Untitled session";
      const lastActivityAt =
        typeof data.lastActivityAt === "number" ? data.lastActivityAt : st.mtimeMs;
      const lastFocusedAt = typeof data.lastFocusedAt === "number" ? data.lastFocusedAt : undefined;

      return {
        sessionId: data.sessionId,
        ...(cliSessionId ? { cliSessionId } : {}),
        title,
        ...(cwd ? { cwd } : {}),
        pinned: data.isStarred === true,
        lastActivityAt,
        ...(lastFocusedAt !== undefined ? { lastFocusedAt } : {}),
      };
    } catch (error) {
      if (signal.aborted) throw error;
      return undefined;
    }
  }

  async #load(signal: AbortSignal): Promise<readonly ClaudeDesktopLocalRecord[]> {
    const dirs = await this.#resolveSessionDirs(signal);
    if (dirs.length === 0) return [];

    const byId = new Map<string, ClaudeDesktopLocalRecord>();
    for (const dir of dirs) {
      signal.throwIfAborted();
      let entries: { name: string; isFile(): boolean }[];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      const archivedHint = await this.#readArchivedHint(dir, signal);
      const localFiles = entries.filter((entry) => {
        if (!entry.isFile() || !entry.name.startsWith("local_") || !entry.name.endsWith(".json")) {
          return false;
        }
        const stem = entry.name.slice(0, -".json".length);
        return !archivedHint.has(stem);
      });
      const loaded = await Promise.all(
        localFiles.map((entry) => this.#readSessionFile(join(dir, entry.name), signal)),
      );
      for (const record of loaded) {
        if (!record) continue;
        const existing = byId.get(record.sessionId);
        if (!existing || record.lastActivityAt > existing.lastActivityAt) {
          byId.set(record.sessionId, record);
        }
      }
    }

    return [...byId.values()].sort(
      (a, b) => b.lastActivityAt - a.lastActivityAt || a.sessionId.localeCompare(b.sessionId),
    );
  }
}

function liveRecordTitle(record: ClaudeSessionRecord): string {
  const name = record.name?.trim();
  if (name) return name;
  const dir = record.cwd ? basename(record.cwd) : "";
  return dir || record.sessionId.slice(0, 8);
}

export interface ClaudeDesktopProviderOptions {
  readonly limit?: number;
}

interface MergedSession {
  readonly id: string;
  readonly title: string;
  readonly cwd?: string | undefined;
  readonly status?: string | undefined;
  readonly running: boolean;
  readonly sortTime: number;
  readonly lastActivityAt: number;
  readonly lastFocusedAt?: number | undefined;
}

/** Claude Desktop Code sessions (local metadata + live status overlay + deep-link switching). */
export class ClaudeDesktopProvider implements SessionProvider {
  readonly id = "claude-desktop";
  readonly kind = "claude session";
  readonly aliases = ["claude", "claude desktop"] as const;
  readonly #store: ClaudeDesktopStore;
  readonly #liveSource: ClaudeSessionSource;
  readonly #opener: ClaudeDesktopOpener;
  readonly #limit: number;

  constructor(
    store: ClaudeDesktopStore,
    liveSource: ClaudeSessionSource,
    opener: ClaudeDesktopOpener,
    options: ClaudeDesktopProviderOptions = {},
  ) {
    this.#store = store;
    this.#liveSource = liveSource;
    this.#opener = opener;
    this.#limit = options.limit ?? DEFAULT_LIMIT;
  }

  async sessions({ windows, signal }: SessionListRequest): Promise<readonly AgentSession[]> {
    const win = findClaudeDesktopWindow(windows);
    if (!win || this.#limit <= 0) return [];

    const [localRecords, liveRecords] = await Promise.all([
      this.#store.sessions(signal),
      this.#liveSource.records(signal).catch((): readonly ClaudeSessionRecord[] => []),
    ]);
    signal.throwIfAborted();

    const liveDesktop = liveRecords
      .filter((r) => r.entrypoint === "claude-desktop")
      .toSorted((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

    const liveByHostId = new Map<string, ClaudeSessionRecord>();
    const liveByCliId = new Map<string, ClaudeSessionRecord>();
    for (const live of liveDesktop) {
      if (live.hostSessionId && !liveByHostId.has(live.hostSessionId)) {
        liveByHostId.set(live.hostSessionId, live);
      }
      if (!liveByCliId.has(live.sessionId)) {
        liveByCliId.set(live.sessionId, live);
      }
    }

    const matchedHostIds = new Set<string>();
    const matchedCliIds = new Set<string>();
    const merged: MergedSession[] = [];

    for (const local of localRecords) {
      const live =
        liveByHostId.get(local.sessionId) ??
        (local.cliSessionId ? liveByCliId.get(local.cliSessionId) : undefined);
      if (live) {
        matchedHostIds.add(local.sessionId);
        if (live.hostSessionId) matchedHostIds.add(live.hostSessionId);
        matchedCliIds.add(live.sessionId);
        if (local.cliSessionId) matchedCliIds.add(local.cliSessionId);
      }
      const title =
        local.title === "Untitled session" && live?.name?.trim() ? live.name.trim() : local.title;
      const cwd = local.cwd ?? (live?.cwd.trim() || undefined);
      const status = live?.status || undefined;
      merged.push({
        id: local.sessionId,
        title,
        ...(cwd ? { cwd } : {}),
        ...(status ? { status } : {}),
        running: live !== undefined,
        sortTime: live ? (live.updatedAt ?? local.lastActivityAt) : local.lastActivityAt,
        lastActivityAt: local.lastActivityAt,
        ...(local.lastFocusedAt !== undefined ? { lastFocusedAt: local.lastFocusedAt } : {}),
      });
    }

    // Include brand-new live Claude Desktop sessions not yet flushed to local_*.json.
    const addedUnmatchedIds = new Set<string>();
    for (const live of liveDesktop) {
      if (live.hostSessionId && matchedHostIds.has(live.hostSessionId)) continue;
      if (matchedCliIds.has(live.sessionId)) continue;
      const id = live.hostSessionId ?? live.sessionId;
      if (addedUnmatchedIds.has(id)) continue;
      addedUnmatchedIds.add(id);
      const cwd = live.cwd.trim() || undefined;
      const status = live.status || undefined;
      merged.push({
        id,
        title: liveRecordTitle(live),
        ...(cwd ? { cwd } : {}),
        ...(status ? { status } : {}),
        running: true,
        sortTime: live.updatedAt ?? 0,
        lastActivityAt: live.updatedAt ?? 0,
      });
    }

    merged.sort(
      (a, b) =>
        Number(b.running) - Number(a.running) ||
        b.sortTime - a.sortTime ||
        b.lastActivityAt - a.lastActivityAt ||
        a.id.localeCompare(b.id),
    );

    const capped = merged.slice(0, this.#limit);

    let currentIndex = capped.findIndex((item) => matchesClaudeDesktopTitle(win.title, item.title));
    if (currentIndex < 0) {
      let bestFocusedAt = 0;
      for (let i = 0; i < capped.length; i++) {
        const focusedAt = capped[i]?.lastFocusedAt ?? 0;
        if (focusedAt > bestFocusedAt) {
          bestFocusedAt = focusedAt;
          currentIndex = i;
        }
      }
    }

    return capped.map(
      (item, index): AgentSession => ({
        provider: this.id,
        id: item.id,
        title: item.title,
        ...(item.cwd ? { cwd: item.cwd } : {}),
        ...(item.status ? { status: item.status } : {}),
        ...(index === currentIndex ? { current: true } : {}),
        windowId: win.id,
      }),
    );
  }

  async focus(session: AgentSession, context: SessionFocusContext): Promise<void> {
    const win = findClaudeDesktopWindow(context.windows);
    const url = claudeDesktopContinueUrl(session.id);
    await this.#opener.open(url, context.signal);
    if (win && !win.focused) {
      await context.desktop.wm.command(wmCommands.focusWindow(win.id), context.signal);
    }
  }
}
