/**
 * Gemini CLI (`@google/gemini-cli`) session provider: detects interactive Gemini CLI panes in
 * kitty (accounting for Node's `--max-old-space-size` relaunch and OSC 0 window titles), reads
 * metadata-only session records from `~/.gemini/tmp/<slug>/chats/` (never reading message
 * contents or credentials), maps running panes to sessions via CLI flags or `/proc/<pid>/stat`
 * start time, and focuses the matching kitty tab, pane and OS window.
 */
import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";
import {
  type KittyPaneLocation,
  type KittyTerminalHelper,
  pairKitty,
} from "../integrations/kitty.ts";
import type {
  AgentSession,
  SessionFocusContext,
  SessionListRequest,
  SessionProvider,
} from "./types.ts";

export type GeminiWindowStatus = "ready" | "working" | "action required";

export interface GeminiWindowTitleInfo {
  readonly status: GeminiWindowStatus;
  readonly context?: string | undefined;
}

const TITLE_READY_RE = /^◇\s+Ready(?:\s+\((.+)\))?$/;
const TITLE_WORKING_SPARK_RE = /^✦\s+(.+?)(?:\s+\(([^)]+)\))?$/;
const TITLE_WORKING_TIMER_RE = /^⏲\s+Working…?(?:\s+\((.+)\))?$/;
const TITLE_ACTION_RE = /^✋\s+Action Required(?:\s+\((.+)\))?$/;
const TITLE_STATIC_RE = /^Gemini CLI(?:\s+\((.+)\))?$/;

/** Parses a Gemini CLI OSC 0 terminal title (trimming trailing 80-char space padding). */
export function parseGeminiWindowTitle(title: string): GeminiWindowTitleInfo | undefined {
  const trimmed = title.trimEnd();
  if (!trimmed) return undefined;

  const ready = TITLE_READY_RE.exec(trimmed);
  if (ready) {
    const context = ready[1]?.trim();
    return context ? { status: "ready", context } : { status: "ready" };
  }

  const spark = TITLE_WORKING_SPARK_RE.exec(trimmed);
  if (spark) {
    const context = spark[2]?.trim();
    return context ? { status: "working", context } : { status: "working" };
  }

  const timer = TITLE_WORKING_TIMER_RE.exec(trimmed);
  if (timer) {
    const context = timer[1]?.trim();
    return context ? { status: "working", context } : { status: "working" };
  }

  const action = TITLE_ACTION_RE.exec(trimmed);
  if (action) {
    const context = action[1]?.trim();
    return context ? { status: "action required", context } : { status: "action required" };
  }

  const staticTitle = TITLE_STATIC_RE.exec(trimmed);
  if (staticTitle) {
    const context = staticTitle[1]?.trim();
    return context ? { status: "ready", context } : { status: "ready" };
  }

  return undefined;
}

const NODE_BIN_RE = /^node(?:js|\d+)?$/i;
const NPX_BINS = new Set(["npx", "pnpx", "bunx"]);
const GEMINI_SCRIPT_PATH_RE = /(?:^|\/)(?:@google\/)?gemini-cli\//i;
const NPX_GEMINI_PKG_RE = /^(?:@google\/gemini-cli|gemini)(?:@[^/]+)?$/i;

const NODE_EVAL_FLAGS = new Set(["-e", "--eval", "-p", "--print"]);
const NODE_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-C",
  "--conditions",
  "--env-file",
  "--env-file-if-exists",
  "--redirect-warnings",
  "--diagnostic-dir",
  "--title",
]);

const NPX_VALUE_FLAGS = new Set([
  "-p",
  "--package",
  "-c",
  "--call",
  "--cache",
  "--registry",
  "--prefix",
  "--userconfig",
]);

const NON_INTERACTIVE_FLAGS = new Set([
  "-p",
  "--prompt",
  "-h",
  "--help",
  "-v",
  "-V",
  "--version",
  "--list-sessions",
  "--delete-session",
]);

const GEMINI_VALUE_FLAGS = new Set([
  "-r",
  "--resume",
  "--session-id",
  "--session-file",
  "-i",
  "--prompt-interactive",
  "-m",
  "--model",
]);

function isGeminiBinaryName(arg: string): boolean {
  const base = basename(arg).toLowerCase();
  return base === "gemini" || base === "gemini.js";
}

function isGeminiScriptPath(arg: string): boolean {
  return isGeminiBinaryName(arg) || GEMINI_SCRIPT_PATH_RE.test(arg);
}

/**
 * If `cmdline` launches Gemini CLI (directly, via Node relaunch, or via npx/pnpx/bunx), returns
 * the index of the first CLI argument following the Gemini binary/script; otherwise undefined.
 */
function geminiArgsStartIndex(cmdline: readonly string[]): number | undefined {
  const exe = cmdline[0];
  if (!exe) return undefined;
  const exeBase = basename(exe).toLowerCase();

  if (exeBase === "gemini" || exeBase === "gemini.js") {
    return 1;
  }

  if (NODE_BIN_RE.test(exeBase)) {
    for (let i = 1; i < cmdline.length; i++) {
      const arg = cmdline[i];
      if (!arg) continue;
      if (arg === "--") {
        const script = cmdline[i + 1];
        return script && isGeminiScriptPath(script) ? i + 2 : undefined;
      }
      if (arg.startsWith("-")) {
        const eqIndex = arg.indexOf("=");
        const flag = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
        if (NODE_EVAL_FLAGS.has(flag)) return undefined;
        if (eqIndex < 0 && NODE_VALUE_FLAGS.has(flag)) i++;
        continue;
      }
      return isGeminiScriptPath(arg) ? i + 1 : undefined;
    }
    return undefined;
  }

  if (NPX_BINS.has(exeBase)) {
    for (let i = 1; i < cmdline.length; i++) {
      const arg = cmdline[i];
      if (!arg) continue;
      if (arg === "--") {
        const pkg = cmdline[i + 1];
        return pkg && NPX_GEMINI_PKG_RE.test(pkg) ? i + 2 : undefined;
      }
      if (arg.startsWith("-")) {
        const eqIndex = arg.indexOf("=");
        const flag = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
        if (eqIndex < 0 && NPX_VALUE_FLAGS.has(flag)) i++;
        continue;
      }
      return NPX_GEMINI_PKG_RE.test(arg) ? i + 1 : undefined;
    }
    return undefined;
  }

  return undefined;
}

/** Whether a process cmdline is an interactive Gemini CLI TUI invocation. */
export function isInteractiveGeminiCmdline(cmdline: readonly string[]): boolean {
  const argsStart = geminiArgsStartIndex(cmdline);
  if (argsStart === undefined) return false;
  for (let i = argsStart; i < cmdline.length; i++) {
    const arg = cmdline[i];
    if (!arg) continue;
    if (arg === "--") break;
    const eqIndex = arg.indexOf("=");
    const flag = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
    if (NON_INTERACTIVE_FLAGS.has(flag)) return false;
    if (eqIndex < 0 && GEMINI_VALUE_FLAGS.has(flag)) {
      const next = cmdline[i + 1];
      if (next && !next.startsWith("-")) i++;
    }
  }
  return true;
}

export interface GeminiSessionArgRef {
  readonly resume?: string;
  readonly sessionId?: string;
}

/** Extracts `-r`/`--resume` or `--session-id` values passed after the Gemini CLI command. */
export function geminiSessionRefFromArgs(
  cmdline: readonly string[],
): GeminiSessionArgRef | undefined {
  const argsStart = geminiArgsStartIndex(cmdline);
  if (argsStart === undefined) return undefined;

  let resume: string | undefined;
  let sessionId: string | undefined;

  for (let i = argsStart; i < cmdline.length; i++) {
    const arg = cmdline[i];
    if (!arg) continue;
    if (arg === "--") break;
    if (arg.startsWith("--resume=")) {
      const value = arg.slice("--resume=".length).trim();
      if (value) resume = value;
      continue;
    }
    if (arg.startsWith("--session-id=")) {
      const value = arg.slice("--session-id=".length).trim();
      if (value) sessionId = value;
      continue;
    }
    if (arg === "-r" || arg === "--resume") {
      const next = cmdline[i + 1]?.trim();
      if (next && !next.startsWith("-")) {
        resume = next;
        i++;
      }
      continue;
    }
    if (arg === "--session-id") {
      const next = cmdline[i + 1]?.trim();
      if (next && !next.startsWith("-")) {
        sessionId = next;
        i++;
      }
    }
  }

  if (!resume && !sessionId) return undefined;
  return {
    ...(resume ? { resume } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

export interface GeminiSessionMetadata {
  readonly sessionId: string;
  readonly startTimeMs?: number | undefined;
  readonly lastUpdatedMs: number;
  readonly summary?: string | undefined;
}

const InitialMetadataSchema = z.object({
  sessionId: z.string().min(1),
  startTime: z.string().nullish(),
  lastUpdated: z.string().nullish(),
  kind: z.string().nullish(),
  summary: z.string().nullish(),
});

const MetadataUpdateSchema = z.object({
  $set: z.object({
    lastUpdated: z.string().nullish(),
    summary: z.string().nullish(),
    kind: z.string().nullish(),
  }),
});

function parseIsoMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Parses metadata-only fields from a Gemini CLI session `.jsonl` (or legacy `.json`) file.
 * Never reads conversation message `content` fields and skips `kind === "subagent"` sessions.
 */
export function parseGeminiSessionJsonl(
  text: string,
  fallbackMtimeMs: number,
): GeminiSessionMetadata | undefined {
  const lines = text.split("\n");
  let firstIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]?.trim()) {
      firstIdx = i;
      break;
    }
  }
  if (firstIdx < 0) return undefined;

  const firstLine = lines[firstIdx] ?? "";
  let initialRaw: unknown;
  let isSingleJson = false;
  try {
    initialRaw = JSON.parse(firstLine);
  } catch {
    // Pretty-printed legacy single-object `.json` file.
    try {
      initialRaw = JSON.parse(text);
      isSingleJson = true;
    } catch {
      return undefined;
    }
  }

  const initialParsed = InitialMetadataSchema.safeParse(initialRaw);
  if (!initialParsed.success) return undefined;
  const initial = initialParsed.data;

  let kind = initial.kind;
  const startTimeMs = parseIsoMs(initial.startTime);
  let lastUpdatedMs = parseIsoMs(initial.lastUpdated) ?? fallbackMtimeMs;
  let summary = initial.summary?.trim() || undefined;

  if (!isSingleJson) {
    for (let i = firstIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line?.includes('"$set"')) continue;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        continue;
      }
      const update = MetadataUpdateSchema.safeParse(raw);
      if (!update.success) continue;
      const patch = update.data.$set;
      if (patch.kind !== undefined) kind = patch.kind ?? undefined;
      if (patch.lastUpdated !== undefined) {
        const updatedMs = parseIsoMs(patch.lastUpdated);
        if (updatedMs !== undefined) lastUpdatedMs = updatedMs;
      }
      if (patch.summary !== undefined) {
        summary = patch.summary?.trim() || undefined;
      }
    }
  }

  if (kind === "subagent") return undefined;

  return {
    sessionId: initial.sessionId,
    ...(startTimeMs !== undefined ? { startTimeMs } : {}),
    lastUpdatedMs,
    ...(summary ? { summary } : {}),
  };
}

/** Lists metadata for Gemini CLI sessions belonging to a working directory. */
export interface GeminiSessionStore {
  sessionsForCwd(cwd: string, signal: AbortSignal): Promise<readonly GeminiSessionMetadata[]>;
}

const ProjectsRegistrySchema = z.object({
  projects: z.record(z.string(), z.string()),
});

const REGISTRY_SLUG_RE = /^[a-z0-9-]+$/;
const TMP_DIR_NAME_RE = /^[a-zA-Z0-9_-]+$/;
const SESSION_FILE_RE = /^session-.*\.jsonl?$/;
const MAX_SESSION_FILE_BYTES = 10 * 1024 * 1024;
const MAX_SESSION_FILES = 20;

function normalizeCwd(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) return "";
  return trimmed.replace(/\/+$/, "") || "/";
}

/** Read-only reader for `~/.gemini` project registries and session metadata files. */
export class FileGeminiSessionStore implements GeminiSessionStore {
  readonly #dir: string;

  constructor(dir: string) {
    this.#dir = dir;
  }

  async sessionsForCwd(
    cwd: string,
    signal: AbortSignal,
  ): Promise<readonly GeminiSessionMetadata[]> {
    signal.throwIfAborted();
    const normCwd = normalizeCwd(cwd);
    if (!normCwd) return [];

    const slug = await this.#resolveSlug(normCwd, signal);
    const chatsDir = join(this.#dir, "tmp", slug, "chats");

    let entries: { name: string; isFile(): boolean }[];
    try {
      entries = await readdir(chatsDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const candidates = entries.filter((e) => e.isFile() && SESSION_FILE_RE.test(e.name));
    if (candidates.length === 0) return [];

    const statted = await Promise.all(
      candidates.map(async (entry) => {
        const filePath = join(chatsDir, entry.name);
        try {
          const info = await stat(filePath);
          if (!info.isFile() || info.size > MAX_SESSION_FILE_BYTES) return undefined;
          return { filePath, mtimeMs: info.mtimeMs };
        } catch {
          return undefined;
        }
      }),
    );

    const recent = statted
      .filter((item): item is { filePath: string; mtimeMs: number } => item !== undefined)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_SESSION_FILES);

    const parsed = await Promise.all(
      recent.map(async ({ filePath, mtimeMs }): Promise<GeminiSessionMetadata | undefined> => {
        try {
          const content = await readFile(filePath, { encoding: "utf8", signal });
          return parseGeminiSessionJsonl(content, mtimeMs);
        } catch {
          return undefined;
        }
      }),
    );

    return parsed
      .filter((item): item is GeminiSessionMetadata => item !== undefined)
      .sort((a, b) => b.lastUpdatedMs - a.lastUpdatedMs);
  }

  async #resolveSlug(normCwd: string, signal: AbortSignal): Promise<string> {
    // 1. Check `<dir>/projects.json`.
    try {
      const raw = await readFile(join(this.#dir, "projects.json"), { encoding: "utf8", signal });
      const parsed = ProjectsRegistrySchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        for (const [projectPath, slug] of Object.entries(parsed.data.projects)) {
          if (normalizeCwd(projectPath) === normCwd && REGISTRY_SLUG_RE.test(slug)) {
            return slug;
          }
        }
      }
    } catch {
      // Fall through to `.project_root` scan.
    }

    // 2. Fallback 1: scan `<dir>/tmp/*/.project_root`.
    try {
      const tmpDir = join(this.#dir, "tmp");
      const entries = await readdir(tmpDir, { withFileTypes: true });
      for (const entry of entries) {
        if (signal.aborted) break;
        if (!entry.isDirectory() || !TMP_DIR_NAME_RE.test(entry.name)) continue;
        try {
          const rootText = await readFile(join(tmpDir, entry.name, ".project_root"), {
            encoding: "utf8",
            signal,
          });
          if (normalizeCwd(rootText) === normCwd) return entry.name;
        } catch {
          // No `.project_root` in this directory; continue scanning.
        }
      }
    } catch {
      // Fall through to legacy SHA-256 hash.
    }

    // 3. Fallback 2: legacy SHA-256 hex digest of normalized cwd.
    return createHash("sha256").update(normCwd).digest("hex");
  }
}

/** Reads the epoch start time (ms) of a running process; replaced with a fake in tests. */
export interface ProcessStartInspector {
  startTimeMs(pid: number, signal: AbortSignal): Promise<number | undefined>;
}

const DEFAULT_CLOCK_TICKS_PER_SEC = 100;

/** Reads `/proc/stat` (`btime`) and `/proc/<pid>/stat` (field 22 `starttime`) on Linux. */
export class LinuxProcessStartInspector implements ProcessStartInspector {
  readonly #ticksPerSec: number;
  #btimeSec: number | undefined;

  constructor(ticksPerSec = DEFAULT_CLOCK_TICKS_PER_SEC) {
    this.#ticksPerSec = ticksPerSec;
  }

  async startTimeMs(pid: number, signal: AbortSignal): Promise<number | undefined> {
    if (signal.aborted) return undefined;
    try {
      const btime = await this.#bootTimeSec(signal);
      if (btime === undefined) return undefined;
      const statText = await readFile(`/proc/${pid}/stat`, { encoding: "utf8", signal });
      const close = statText.lastIndexOf(")");
      if (close < 0) return undefined;
      const fields = statText.slice(close + 2).split(" ");
      // Field 3 (state) is index 0; field 22 (starttime) is index 19.
      if (fields[0] === "Z" || fields[0] === "X") return undefined;
      const startTicks = Number(fields[19]);
      if (!Number.isFinite(startTicks) || startTicks < 0) return undefined;
      return (btime + startTicks / this.#ticksPerSec) * 1000;
    } catch {
      return undefined;
    }
  }

  async #bootTimeSec(signal: AbortSignal): Promise<number | undefined> {
    if (this.#btimeSec !== undefined) return this.#btimeSec;
    try {
      const text = await readFile("/proc/stat", { encoding: "utf8", signal });
      const match = /^btime\s+(\d+)\b/m.exec(text);
      if (!match?.[1]) return undefined;
      const btime = Number(match[1]);
      if (!Number.isFinite(btime)) return undefined;
      this.#btimeSec = btime;
      return btime;
    } catch {
      return undefined;
    }
  }
}

const PROC_START_MATCH_WINDOW_MS = 15_000;
const POSITIVE_INT_RE = /^\d+$/;

function isReportedInteractiveGemini(
  lastReportedCmdline: string | undefined,
): string[] | undefined {
  if (!lastReportedCmdline) return undefined;
  const tokens = lastReportedCmdline.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return undefined;
  return isInteractiveGeminiCmdline(tokens) ? tokens : undefined;
}

interface GeminiPaneEntry {
  readonly pid: number;
  readonly cmdline: readonly string[];
  readonly titleInfo: GeminiWindowTitleInfo | undefined;
  readonly location: KittyPaneLocation;
}

interface GeminiCliMeta {
  readonly pid: number;
  readonly location: KittyPaneLocation;
}

/** Interactive Gemini CLI sessions running in kitty tabs/panes. */
export class GeminiCliProvider implements SessionProvider {
  readonly id = "gemini-cli";
  readonly kind = "gemini session";
  readonly aliases = ["gemini", "gemini cli"] as const;
  readonly #kitty: KittyTerminalHelper | undefined;
  readonly #store: GeminiSessionStore;
  readonly #procStart: ProcessStartInspector | undefined;

  constructor(
    kitty: KittyTerminalHelper | undefined,
    store: GeminiSessionStore,
    procStart?: ProcessStartInspector,
  ) {
    this.#kitty = kitty;
    this.#store = store;
    this.#procStart = procStart;
  }

  async sessions({ windows, signal }: SessionListRequest): Promise<readonly AgentSession[]> {
    if (!this.#kitty) return [];
    const instances = await this.#kitty.instances(signal);
    if (instances.length === 0) return [];
    const pairs = pairKitty(windows, instances);

    const panes: GeminiPaneEntry[] = [];
    const seenPids = new Set<number>();

    for (const [windowId, { socket, os }] of pairs) {
      for (const tab of os.tabs) {
        for (const pane of tab.windows) {
          if (pane.at_prompt === true) continue;
          const procs = pane.foreground_processes ?? [];
          let matchedProc:
            | { readonly pid: number; readonly cmdline: readonly string[] }
            | undefined;
          let hasNonInteractiveGemini = false;

          // Check foreground processes innermost outward.
          for (let i = procs.length - 1; i >= 0; i--) {
            const proc = procs[i];
            if (!proc) continue;
            if (isInteractiveGeminiCmdline(proc.cmdline)) {
              const pid = proc.pid ?? pane.pid;
              if (pid !== undefined && !seenPids.has(pid)) {
                matchedProc = { pid, cmdline: proc.cmdline };
              }
              break;
            }
            if (geminiArgsStartIndex(proc.cmdline) !== undefined) {
              hasNonInteractiveGemini = true;
            }
          }

          const titleInfo = parseGeminiWindowTitle(pane.title);

          if (matchedProc) {
            seenPids.add(matchedProc.pid);
            panes.push({
              pid: matchedProc.pid,
              cmdline: matchedProc.cmdline,
              titleInfo,
              location: { pid: matchedProc.pid, windowId, socket, os, tab, pane },
            });
            continue;
          }

          if (hasNonInteractiveGemini) continue;

          // Fallback when no foreground process matched: check last_reported_cmdline or OSC title.
          const reportedTokens = isReportedInteractiveGemini(pane.last_reported_cmdline);
          if (!reportedTokens && !titleInfo) continue;

          const fallbackPid = procs.at(-1)?.pid ?? pane.pid;
          if (fallbackPid === undefined || seenPids.has(fallbackPid)) continue;
          seenPids.add(fallbackPid);
          panes.push({
            pid: fallbackPid,
            cmdline: reportedTokens ?? [],
            titleInfo,
            location: { pid: fallbackPid, windowId, socket, os, tab, pane },
          });
        }
      }
    }

    if (panes.length === 0) return [];

    // Deduplicate store reads per normalized cwd.
    const sessionsByCwd = new Map<string, readonly GeminiSessionMetadata[]>();
    const uniqueCwds = [
      ...new Set(
        panes
          .map((p) => (p.location.pane.cwd ? normalizeCwd(p.location.pane.cwd) : ""))
          .filter(Boolean),
      ),
    ];
    await Promise.all(
      uniqueCwds.map(async (cwd) => {
        const list = await this.#store.sessionsForCwd(cwd, signal).catch(() => []);
        sessionsByCwd.set(cwd, list);
      }),
    );

    const procStartMsList = this.#procStart
      ? await Promise.all(
          panes.map((entry) =>
            this.#procStart?.startTimeMs(entry.pid, signal).catch(() => undefined),
          ),
        )
      : panes.map(() => undefined);

    // Match panes to sessions in priority passes so explicit flags and proc start times claim
    // their sessions before newest-unclaimed fallbacks run.
    const matchedSessions: (GeminiSessionMetadata | undefined)[] = new Array(panes.length).fill(
      undefined,
    );
    const claimedIds = new Set<string>();
    const explicitResolved = new Set<number>();

    const paneSessions = (entry: GeminiPaneEntry): readonly GeminiSessionMetadata[] => {
      const cwd = entry.location.pane.cwd ? normalizeCwd(entry.location.pane.cwd) : "";
      return cwd ? (sessionsByCwd.get(cwd) ?? []) : [];
    };

    // Pass 1: explicit `--session-id <id>`, `--resume <id>`, or `--resume <1-based-int>`.
    for (let i = 0; i < panes.length; i++) {
      const entry = panes[i];
      if (!entry) continue;
      const ref = geminiSessionRefFromArgs(entry.cmdline);
      if (!ref) continue;
      const list = paneSessions(entry);

      const explicitId =
        ref.sessionId ??
        (ref.resume && ref.resume !== "latest" && !POSITIVE_INT_RE.test(ref.resume)
          ? ref.resume
          : undefined);

      if (explicitId) {
        explicitResolved.add(i);
        const found = list.find(
          (s) => s.sessionId === explicitId || s.sessionId.startsWith(explicitId),
        );
        if (found) {
          matchedSessions[i] = found;
          claimedIds.add(found.sessionId);
        }
        continue;
      }

      if (ref.resume && POSITIVE_INT_RE.test(ref.resume)) {
        explicitResolved.add(i);
        const idx = Number(ref.resume);
        const found = idx >= 1 ? list[idx - 1] : undefined;
        if (found) {
          matchedSessions[i] = found;
          claimedIds.add(found.sessionId);
        }
      }
    }

    // Pass 2: match by process start time within +/- 15 s.
    for (let i = 0; i < panes.length; i++) {
      if (explicitResolved.has(i)) continue;
      const entry = panes[i];
      const procStartMs = procStartMsList[i];
      if (!entry || procStartMs === undefined) continue;
      const list = paneSessions(entry);
      let best: GeminiSessionMetadata | undefined;
      let bestDiff = Number.POSITIVE_INFINITY;
      for (const s of list) {
        if (claimedIds.has(s.sessionId) || s.startTimeMs === undefined) continue;
        const diff = Math.abs(s.startTimeMs - procStartMs);
        if (diff <= PROC_START_MATCH_WINDOW_MS && diff < bestDiff) {
          bestDiff = diff;
          best = s;
        }
      }
      if (best) {
        matchedSessions[i] = best;
        claimedIds.add(best.sessionId);
      }
    }

    // Pass 3: fall back to newest unclaimed session (or newest overall).
    for (let i = 0; i < panes.length; i++) {
      if (explicitResolved.has(i) || matchedSessions[i] !== undefined) continue;
      const entry = panes[i];
      if (!entry) continue;
      const list = paneSessions(entry);
      if (list.length === 0) continue;
      const found = list.find((s) => !claimedIds.has(s.sessionId)) ?? list[0];
      if (found) {
        matchedSessions[i] = found;
        claimedIds.add(found.sessionId);
      }
    }

    return panes.map((entry, idx): AgentSession => {
      const matched = matchedSessions[idx];
      const cwd = entry.location.pane.cwd;
      const status = entry.titleInfo?.status ?? "ready";
      const title =
        matched?.summary?.trim() ||
        entry.titleInfo?.context?.trim() ||
        (cwd ? basename(cwd) : "") ||
        matched?.sessionId.slice(0, 8) ||
        "new session";
      const id = matched?.sessionId ?? `pid:${entry.pid}`;
      const active = Boolean(entry.location.tab.is_active && entry.location.pane.is_active);
      return {
        provider: this.id,
        id,
        title,
        ...(cwd ? { cwd } : {}),
        status,
        ...(active ? { current: true } : {}),
        windowId: entry.location.windowId,
        meta: { pid: entry.pid, location: entry.location } satisfies GeminiCliMeta,
      };
    });
  }

  async focus(session: AgentSession, context: SessionFocusContext): Promise<void> {
    if (!this.#kitty)
      throw new Error(`kitty remote control is disabled; cannot focus "${session.title}"`);
    const meta = session.meta as GeminiCliMeta | undefined;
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
