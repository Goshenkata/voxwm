/**
 * Antigravity CLI (`agy`) session provider: detects interactive `agy` panes in kitty, maps each
 * process to its open conversation via `/proc/<pid>/fd` (`presence/<uuid>.lock`), enriches with
 * read-only metadata from `~/.gemini/antigravity-cli/conversation_summaries.db`, and focuses the
 * matching kitty tab, pane and OS window.
 */
import { readdir, readlink } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  type KittyPaneLocation,
  type KittyTerminalHelper,
  pairKitty,
} from "../integrations/kitty.ts";
import {
  type AntigravitySummaryRow,
  AntigravitySummaryRowSchema,
  DEFAULT_SQLITE_TIMEOUT_MS,
  firstWorkspacePath,
  normalizeAntigravityStatus,
  openReadOnlyDb,
  resolveConversationTitle,
} from "./antigravity-db.ts";
import type {
  AgentSession,
  SessionFocusContext,
  SessionListRequest,
  SessionProvider,
} from "./types.ts";

/** Non-interactive flags that run `agy` headlessly or outside a terminal TUI. */
const NON_INTERACTIVE_FLAGS = new Set([
  "-p",
  "--print",
  "--prompt",
  "--hub",
  "-h",
  "--help",
  "-v",
  "-V",
  "--version",
]);

/** Non-interactive subcommands that are not a live TUI conversation. */
const NON_INTERACTIVE_SUBCOMMANDS = new Set([
  "acp",
  "agent",
  "agents",
  "auth",
  "changelog",
  "config",
  "conversations",
  "doctor",
  "help",
  "install",
  "login",
  "logout",
  "mcp",
  "mic-serve",
  "models",
  "plugin",
  "plugins",
  "remote-control",
  "server",
  "update",
  "usage",
  "version",
]);

/** Flags that consume the following argument as a value rather than a subcommand. */
const VALUE_FLAGS = new Set([
  "-r",
  "--resume",
  "--conversation",
  "-i",
  "--prompt-interactive",
  "-m",
  "--model",
  "--mode",
  "--agent",
  "--effort",
  "--input-format",
  "--output-format",
  "--json-schema",
  "--log-file",
  "--print-timeout",
  "--project",
  "--settings",
  "--add-dir",
  "--app_data_dir",
  "--app-data-dir",
  "-d",
  "--dir",
  "-C",
  "--cwd",
  "--hub-port",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a kitty foreground process cmdline is an interactive `agy` TUI session. */
export function isInteractiveAgyCmdline(cmdline: readonly string[]): boolean {
  const exe = cmdline[0];
  if (!exe || basename(exe).toLowerCase() !== "agy") return false;
  let expectingValue = false;
  let firstPositional: string | undefined;
  for (const arg of cmdline.slice(1)) {
    if (expectingValue) {
      expectingValue = false;
      continue;
    }
    if (arg === "--") break;
    const eqIndex = arg.indexOf("=");
    const flag = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
    if (NON_INTERACTIVE_FLAGS.has(flag)) return false;
    if (flag.startsWith("-")) {
      if (eqIndex < 0 && VALUE_FLAGS.has(flag)) expectingValue = true;
      continue;
    }
    if (firstPositional === undefined) {
      firstPositional = arg;
      if (NON_INTERACTIVE_SUBCOMMANDS.has(arg.toLowerCase())) return false;
    }
  }
  return true;
}

/** Extracts a conversation UUID passed via `-r` / `--resume` / `--conversation`, if any. */
export function conversationIdFromArgs(cmdline: readonly string[]): string | undefined {
  for (let i = 1; i < cmdline.length; i++) {
    const arg = cmdline[i];
    if (!arg || arg === "--") break;
    for (const prefix of ["--resume=", "--conversation="]) {
      if (arg.startsWith(prefix)) {
        const value = arg.slice(prefix.length).trim();
        if (UUID_RE.test(value)) return value;
      }
    }
    if (arg === "-r" || arg === "--resume" || arg === "--conversation") {
      const next = cmdline[i + 1]?.trim();
      if (next && UUID_RE.test(next)) return next;
      i++;
    }
  }
  return undefined;
}

/** Extracts a conversation UUID from a `/proc/<pid>/fd` target path inside `presenceDir`. */
export function parsePresenceLockTarget(target: string, presenceDir: string): string | undefined {
  const prefix = presenceDir.endsWith("/") ? presenceDir : `${presenceDir}/`;
  if (!target.startsWith(prefix) || !target.endsWith(".lock")) return undefined;
  const id = target.slice(prefix.length, -".lock".length);
  return UUID_RE.test(id) ? id : undefined;
}

/** Finds the open conversation UUID for a running `agy` PID; replaced with a fake in tests. */
export interface AgyPresenceInspector {
  conversationIdForPid(pid: number, signal: AbortSignal): Promise<string | undefined>;
}

/** Inspects `/proc/<pid>/fd` symlinks for `<dir>/presence/<uuid>.lock`. */
export class ProcAgyPresenceInspector implements AgyPresenceInspector {
  readonly #presenceDir: string;

  constructor(dir: string) {
    this.#presenceDir = join(dir, "presence");
  }

  async conversationIdForPid(pid: number, signal: AbortSignal): Promise<string | undefined> {
    signal.throwIfAborted();
    const fdDir = `/proc/${pid}/fd`;
    let entries: string[];
    try {
      entries = await readdir(fdDir);
    } catch {
      return undefined;
    }
    for (const fd of entries) {
      if (signal.aborted) return undefined;
      const target = await readlink(`${fdDir}/${fd}`).catch(() => "");
      const id = parsePresenceLockTarget(target, this.#presenceDir);
      if (id) return id;
    }
    return undefined;
  }
}

/** Reads `agy` conversation metadata by conversation id; replaced with a fake in tests. */
export interface AgySummarySource {
  summaries(
    ids: readonly string[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, AntigravitySummaryRow>>;
}

/** Read-only SQLite reader for `<dir>/conversation_summaries.db`. */
export class SqliteAgySummarySource implements AgySummarySource {
  readonly #dbPath: string;
  readonly #timeoutMs: number;

  constructor(dir: string, options: { readonly timeoutMs?: number } = {}) {
    this.#dbPath = join(dir, "conversation_summaries.db");
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_SQLITE_TIMEOUT_MS;
  }

  async summaries(
    ids: readonly string[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<string, AntigravitySummaryRow>> {
    signal.throwIfAborted();
    const unique = [...new Set(ids.filter(Boolean))];
    if (unique.length === 0) return new Map();
    const db = openReadOnlyDb(this.#dbPath, this.#timeoutMs);
    if (!db) return new Map();
    try {
      const placeholders = unique.map(() => "?").join(", ");
      const rawRows = db
        .prepare(
          `SELECT conversation_id, title, preview, workspace_uris, status, source, project_id,
                  not_fully_idle, last_modified_time
           FROM conversation_summaries
           WHERE conversation_id IN (${placeholders}) AND killed = 0`,
        )
        .all(...unique);
      const map = new Map<string, AntigravitySummaryRow>();
      for (const raw of rawRows) {
        const parsed = AntigravitySummaryRowSchema.safeParse(raw);
        if (parsed.success) map.set(parsed.data.conversation_id, parsed.data);
      }
      return map;
    } catch {
      return new Map();
    } finally {
      db.close();
    }
  }
}

interface AgyPaneEntry {
  readonly pid: number;
  readonly cmdline: readonly string[];
  readonly location: KittyPaneLocation;
}

interface AgyCliMeta {
  readonly pid: number;
  readonly location: KittyPaneLocation;
}

/** Interactive `agy` CLI sessions running in kitty tabs/panes. */
export class AgyCliProvider implements SessionProvider {
  readonly id = "agy";
  readonly kind = "agy session";
  readonly aliases = [
    "antigravity",
    "antigravity cli",
    "agy cli",
    "anti gravity",
    "anti gravity cli",
  ] as const;
  readonly #kitty: KittyTerminalHelper | undefined;
  readonly #presence: AgyPresenceInspector;
  readonly #summaries: AgySummarySource;

  constructor(
    kitty: KittyTerminalHelper | undefined,
    presence: AgyPresenceInspector,
    summaries: AgySummarySource,
  ) {
    this.#kitty = kitty;
    this.#presence = presence;
    this.#summaries = summaries;
  }

  async sessions({ windows, signal }: SessionListRequest): Promise<readonly AgentSession[]> {
    if (!this.#kitty) return [];
    const instances = await this.#kitty.instances(signal);
    if (instances.length === 0) return [];
    const pairs = pairKitty(windows, instances);
    const panes: AgyPaneEntry[] = [];
    const seenPids = new Set<number>();

    for (const [windowId, { socket, os }] of pairs) {
      for (const tab of os.tabs) {
        for (const pane of tab.windows) {
          if (pane.at_prompt === true) continue;
          const procs = pane.foreground_processes ?? [];
          // Check from innermost foreground process outward.
          for (let i = procs.length - 1; i >= 0; i--) {
            const proc = procs[i];
            if (
              proc?.pid === undefined ||
              seenPids.has(proc.pid) ||
              !isInteractiveAgyCmdline(proc.cmdline)
            ) {
              continue;
            }
            seenPids.add(proc.pid);
            panes.push({
              pid: proc.pid,
              cmdline: proc.cmdline,
              location: { pid: proc.pid, windowId, socket, os, tab, pane },
            });
            break;
          }
        }
      }
    }

    if (panes.length === 0) return [];

    const resolvedIds = await Promise.all(
      panes.map(async (entry) => {
        const locked = await this.#presence
          .conversationIdForPid(entry.pid, signal)
          .catch(() => undefined);
        return locked ?? conversationIdFromArgs(entry.cmdline);
      }),
    );

    const uuids = resolvedIds.filter((id): id is string => id !== undefined);
    const summaryMap =
      uuids.length > 0
        ? await this.#summaries.summaries(uuids, signal).catch(() => new Map())
        : new Map<string, AntigravitySummaryRow>();

    return panes.map((entry, idx): AgentSession => {
      const conversationId = resolvedIds[idx];
      const summary = conversationId ? summaryMap.get(conversationId) : undefined;
      const cwd =
        (summary ? firstWorkspacePath(summary.workspace_uris) : undefined) ??
        entry.location.pane.cwd;
      const id = conversationId ?? `pid:${entry.pid}`;
      const title = summary
        ? resolveConversationTitle({
            title: summary.title,
            preview: summary.preview,
            cwd,
            id,
          })
        : conversationId
          ? resolveConversationTitle({ cwd, id: conversationId })
          : cwd
            ? `${basename(cwd)} (new session)`
            : "new session";
      const status = summary
        ? normalizeAntigravityStatus(summary.status, summary.not_fully_idle)
        : "idle";
      const active = Boolean(entry.location.tab.is_active && entry.location.pane.is_active);
      return {
        provider: this.id,
        id,
        title,
        ...(cwd ? { cwd } : {}),
        status,
        ...(active ? { current: true } : {}),
        windowId: entry.location.windowId,
        meta: { pid: entry.pid, location: entry.location } satisfies AgyCliMeta,
      };
    });
  }

  async focus(session: AgentSession, context: SessionFocusContext): Promise<void> {
    if (!this.#kitty)
      throw new Error(`kitty remote control is disabled; cannot focus "${session.title}"`);
    const meta = session.meta as AgyCliMeta | undefined;
    const loc =
      meta?.pid !== undefined
        ? ((await this.#kitty.locatePids(new Set([meta.pid]), context.windows, context.signal)).get(
            meta.pid,
          ) ?? meta.location)
        : undefined;
    if (!loc) throw new Error(`couldn't find a kitty window for session "${session.title}"`);
    await this.#kitty.focus(loc, context.desktop, context.windows, context.signal);
  }
}
