/**
 * Claude session providers (`claude-code` for CLI sessions in kitty, `claude-desktop` for sessions
 * inside Claude Desktop). Reads only `~/.claude/sessions/<pid>.json` (never `*.key` files and
 * never connects to `messagingSocketPath`), dropping dead or PID-recycled processes.
 */
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import type { WindowInfo } from "../desktop/types.ts";
import { wmCommands } from "../desktop/wm-commands.ts";
import type { KittyPaneLocation, KittyTerminalHelper } from "../integrations/kitty.ts";
import type {
  AgentSession,
  SessionFocusContext,
  SessionListRequest,
  SessionProvider,
} from "./types.ts";

export const CLAUDE_DESKTOP_APP = "com.anthropic.Claude";

const SessionFileSchema = z.object({
  pid: z.number().int().positive(),
  sessionId: z.string().min(1),
  cwd: z.string().default(""),
  name: z.string().optional(),
  nameSource: z.string().optional(),
  status: z.string().optional(),
  updatedAt: z.number().optional(),
  procStart: z.union([z.string(), z.number()]).transform(String).optional(),
  entrypoint: z.string().optional(),
  hostSessionId: z.string().optional(),
});

export interface ClaudeSessionRecord {
  readonly pid: number;
  readonly sessionId: string;
  readonly cwd: string;
  readonly name?: string | undefined;
  readonly nameSource?: string | undefined;
  readonly status?: string | undefined;
  readonly updatedAt?: number | undefined;
  readonly procStart?: string | undefined;
  readonly entrypoint?: string | undefined;
  readonly hostSessionId?: string | undefined;
}

/** Lists live Claude session records; replaced with a fake in tests. */
export interface ClaudeSessionSource {
  records(signal: AbortSignal): Promise<readonly ClaudeSessionRecord[]>;
}

/** Checks whether a process from a session file is still running. */
export interface ProcessInspector {
  isAlive(pid: number, procStart?: string): Promise<boolean>;
}

/** Parses field 22 (starttime) from a Linux `/proc/<pid>/stat` line; undefined for zombies/bad data. */
export function parseProcStart(stat: string): string | undefined {
  const close = stat.lastIndexOf(")");
  if (close < 0) return undefined;
  const fields = stat.slice(close + 2).split(" ");
  // Field 3 (state) is index 0; field 22 (starttime) is index 19.
  if (fields[0] === "Z" || fields[0] === "X") return undefined;
  return fields[19] || undefined;
}

export class LinuxProcessInspector implements ProcessInspector {
  async isAlive(pid: number, procStart?: string): Promise<boolean> {
    let stat: string;
    try {
      stat = await readFile(`/proc/${pid}/stat`, "utf8");
    } catch {
      return false;
    }
    const start = parseProcStart(stat);
    if (!start) return false;
    return procStart === undefined || start === procStart;
  }
}

/** Reads `<dir>/*.json` Claude session files and drops dead or recycled PIDs. */
export class FileClaudeSessionSource implements ClaudeSessionSource {
  readonly #dir: string;
  readonly #processes: ProcessInspector;
  readonly #ttlMs: number;
  #cached: { readonly at: number; readonly records: readonly ClaudeSessionRecord[] } | undefined;
  #pending: Promise<readonly ClaudeSessionRecord[]> | undefined;

  constructor(
    dir: string,
    processes: ProcessInspector = new LinuxProcessInspector(),
    options: { readonly cacheTtlMs?: number } = {},
  ) {
    this.#dir = dir;
    this.#processes = processes;
    this.#ttlMs = options.cacheTtlMs ?? 0;
  }

  async records(signal: AbortSignal): Promise<readonly ClaudeSessionRecord[]> {
    signal.throwIfAborted();
    if (this.#ttlMs <= 0) return this.#load(signal);
    if (this.#cached && performance.now() - this.#cached.at < this.#ttlMs)
      return this.#cached.records;
    if (!this.#pending) {
      const fetchPromise = this.#load(AbortSignal.timeout(1_500)).then(
        (records) => {
          this.#cached = { at: performance.now(), records };
          this.#pending = undefined;
          return records;
        },
        (error) => {
          this.#pending = undefined;
          throw error;
        },
      );
      fetchPromise.catch(() => {});
      this.#pending = fetchPromise;
    }
    return this.#pending;
  }

  async #load(signal: AbortSignal): Promise<readonly ClaudeSessionRecord[]> {
    let entries: { name: string; isFile(): boolean }[];
    try {
      entries = await readdir(this.#dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const jsonFiles = entries.filter((e) => e.isFile() && e.name.endsWith(".json"));
    const loaded = await Promise.all(
      jsonFiles.map(async (entry): Promise<ClaudeSessionRecord | undefined> => {
        try {
          const raw = await readFile(join(this.#dir, entry.name), { encoding: "utf8", signal });
          const parsed = SessionFileSchema.safeParse(JSON.parse(raw));
          if (!parsed.success) return undefined;
          const record = parsed.data;
          if (!(await this.#processes.isAlive(record.pid, record.procStart))) return undefined;
          return record;
        } catch {
          return undefined;
        }
      }),
    );
    return loaded
      .filter((r): r is ClaudeSessionRecord => r !== undefined)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.pid - b.pid);
  }
}

function recordTitle(record: ClaudeSessionRecord): string {
  const name = record.name?.trim();
  if (name) return name;
  const dir = record.cwd ? basename(record.cwd) : "";
  return dir || record.sessionId.slice(0, 8);
}

/** Finds the Claude Desktop window (preferring the focused one if several are open). */
export function findClaudeDesktopWindow(windows: readonly WindowInfo[]): WindowInfo | undefined {
  const matches = windows.filter((w) => w.app.toLowerCase() === CLAUDE_DESKTOP_APP.toLowerCase());
  return matches.find((w) => w.focused) ?? matches[0];
}

interface CliMeta {
  readonly pid: number;
  readonly location?: KittyPaneLocation | undefined;
}

/** Claude Code CLI sessions (`entrypoint: "cli"`), paired to and focused through kitty. */
export class ClaudeCodeProvider implements SessionProvider {
  readonly id = "claude-code";
  readonly kind = "claude session";
  readonly aliases = ["claude", "claude code"] as const;
  readonly #source: ClaudeSessionSource;
  readonly #kitty: KittyTerminalHelper | undefined;

  constructor(source: ClaudeSessionSource, kitty: KittyTerminalHelper | undefined) {
    this.#source = source;
    this.#kitty = kitty;
  }

  async sessions({ windows, signal }: SessionListRequest): Promise<readonly AgentSession[]> {
    const cli = (await this.#source.records(signal)).filter(
      (r) => r.entrypoint === undefined || r.entrypoint === "cli",
    );
    if (cli.length === 0) return [];
    const locations = this.#kitty
      ? await this.#kitty.locatePids(new Set(cli.map((r) => r.pid)), windows, signal)
      : new Map<number, KittyPaneLocation>();
    return cli.map((r): AgentSession => {
      const loc = locations.get(r.pid);
      const active = loc ? Boolean(loc.tab.is_active && loc.pane.is_active) : undefined;
      return {
        provider: this.id,
        id: r.sessionId,
        title: recordTitle(r),
        ...(r.cwd ? { cwd: r.cwd } : {}),
        ...(r.status ? { status: r.status } : {}),
        ...(active ? { current: true } : {}),
        ...(loc ? { windowId: loc.windowId } : {}),
        meta: { pid: r.pid, location: loc } satisfies CliMeta,
      };
    });
  }

  async focus(session: AgentSession, context: SessionFocusContext): Promise<void> {
    if (!this.#kitty)
      throw new Error(`kitty remote control is disabled; cannot focus "${session.title}"`);
    const meta = session.meta as CliMeta | undefined;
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

/** Claude Desktop sessions (`entrypoint: "claude-desktop"`), listed under Claude Desktop. */
export class ClaudeDesktopProvider implements SessionProvider {
  readonly id = "claude-desktop";
  readonly kind = "claude session";
  readonly aliases = ["claude", "claude desktop"] as const;
  readonly #source: ClaudeSessionSource;

  constructor(source: ClaudeSessionSource) {
    this.#source = source;
  }

  async sessions({ windows, signal }: SessionListRequest): Promise<readonly AgentSession[]> {
    const desktop = (await this.#source.records(signal)).filter(
      (r) => r.entrypoint === "claude-desktop",
    );
    if (desktop.length === 0) return [];
    const win = findClaudeDesktopWindow(windows);
    return desktop.map(
      (r): AgentSession => ({
        provider: this.id,
        id: r.hostSessionId ?? r.sessionId,
        title: recordTitle(r),
        ...(r.status ? { status: r.status } : {}),
        ...(win ? { windowId: win.id } : {}),
      }),
    );
  }

  async focus(session: AgentSession, context: SessionFocusContext): Promise<void> {
    const win = findClaudeDesktopWindow(context.windows);
    if (win && !win.focused)
      await context.desktop.wm.command(wmCommands.focusWindow(win.id), context.signal);
    context.notify(
      "Claude Desktop",
      win
        ? `Focused Claude Desktop; can't pick "${session.title}" yet.`
        : `Claude Desktop window not found for "${session.title}".`,
    );
  }
}
