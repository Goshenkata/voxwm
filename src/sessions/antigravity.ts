/**
 * Antigravity Desktop session provider: reads recent conversations read-only from Antigravity's
 * `conversation_summaries.db` (plus optional `.pbtxt` annotations and project folder URIs),
 * matches the Electron window's truncated title to identify the active conversation, and focuses
 * a chosen conversation via the window manager and Antigravity's quick-picker shortcut (`ctrl+k`).
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { type KeyCombo, parseCombo } from "../actions/keys.ts";
import { CancelledError } from "../core/types.ts";
import type { WindowInfo } from "../desktop/types.ts";
import { wmCommands } from "../desktop/wm-commands.ts";
import {
  type AntigravitySummaryRow,
  AntigravitySummaryRowSchema,
  DEFAULT_SQLITE_TIMEOUT_MS,
  firstWorkspacePath,
  normalizeAntigravityStatus,
  openReadOnlyDb,
  readConversationAnnotation,
  resolveConversationTitle,
} from "./antigravity-db.ts";
import type {
  AgentSession,
  SessionFocusContext,
  SessionListRequest,
  SessionProvider,
} from "./types.ts";

export const DEFAULT_ANTIGRAVITY_APPS = ["antigravity-app", "antigravity"] as const;

const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;

const ProjectFileSchema = z.object({
  projectResources: z
    .object({
      resources: z
        .array(
          z.object({
            folderUri: z.string().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});

export interface AntigravityConversation {
  readonly id: string;
  readonly title: string;
  readonly cwd?: string | undefined;
  readonly status: string;
  readonly lastModifiedTime: string;
}

/** Lists recent Antigravity Desktop conversations; replaced with a fake in tests. */
export interface AntigravityConversationSource {
  conversations(limit: number, signal: AbortSignal): Promise<readonly AntigravityConversation[]>;
}

export interface SqliteAntigravityOptions {
  readonly projectsDir?: string;
  readonly timeoutMs?: number;
  readonly cacheTtlMs?: number;
}

async function readProjectFolder(
  projectsDir: string,
  projectId: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (!SAFE_ID_RE.test(projectId)) return undefined;
  try {
    const raw = await readFile(join(projectsDir, `${projectId}.json`), {
      encoding: "utf8",
      signal,
    });
    const parsed = ProjectFileSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return undefined;
    for (const resource of parsed.data.projectResources?.resources ?? []) {
      const uri = resource.folderUri?.trim();
      if (!uri) continue;
      try {
        return uri.startsWith("file://") ? fileURLToPath(uri) : uri;
      } catch {}
    }
    return undefined;
  } catch {
    return undefined;
  }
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

/** Read-only SQLite + annotation reader for Antigravity Desktop conversations. */
export class SqliteAntigravityConversationSource implements AntigravityConversationSource {
  readonly #dir: string;
  readonly #dbPath: string;
  readonly #projectsDir: string | undefined;
  readonly #timeoutMs: number;
  readonly #ttlMs: number;
  #cached:
    | {
        readonly at: number;
        readonly limit: number;
        readonly conversations: readonly AntigravityConversation[];
      }
    | undefined;
  #pending:
    | {
        readonly limit: number;
        readonly promise: Promise<readonly AntigravityConversation[]>;
      }
    | undefined;

  constructor(dir: string, options: SqliteAntigravityOptions = {}) {
    this.#dir = dir;
    this.#dbPath = join(dir, "conversation_summaries.db");
    this.#projectsDir = options.projectsDir;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_SQLITE_TIMEOUT_MS;
    this.#ttlMs = options.cacheTtlMs ?? 0;
  }

  async conversations(
    limit: number,
    signal: AbortSignal,
  ): Promise<readonly AntigravityConversation[]> {
    signal.throwIfAborted();
    if (limit <= 0) return [];
    if (this.#ttlMs <= 0) return this.#load(limit, signal);
    if (
      this.#cached &&
      this.#cached.limit >= limit &&
      performance.now() - this.#cached.at < this.#ttlMs
    ) {
      return this.#cached.conversations.slice(0, limit);
    }
    if (this.#pending && this.#pending.limit >= limit) {
      const rows = await raceAbort(this.#pending.promise, signal);
      return rows.slice(0, limit);
    }
    let pending:
      | { readonly limit: number; readonly promise: Promise<readonly AntigravityConversation[]> }
      | undefined;
    const tracked = this.#load(limit, AbortSignal.timeout(Math.max(this.#timeoutMs, 1_500))).then(
      (conversations) => {
        if (
          !this.#cached ||
          limit >= this.#cached.limit ||
          performance.now() - this.#cached.at >= this.#ttlMs
        ) {
          this.#cached = { at: performance.now(), limit, conversations };
        }
        if (this.#pending === pending) this.#pending = undefined;
        return conversations;
      },
      (error) => {
        if (this.#pending === pending) this.#pending = undefined;
        throw error;
      },
    );
    tracked.catch(() => {});
    pending = { limit, promise: tracked };
    this.#pending = pending;
    return raceAbort(tracked, signal);
  }

  #readRows(limit: number): readonly AntigravitySummaryRow[] {
    const db = openReadOnlyDb(this.#dbPath, this.#timeoutMs);
    if (!db) return [];
    try {
      const overfetch = Math.max(limit * 3, 24);
      const rawRows = db
        .prepare(
          `SELECT conversation_id, title, preview, workspace_uris, status, source, project_id, not_fully_idle, last_modified_time
           FROM conversation_summaries
           WHERE parent_conversation_id = '' AND killed = 0 AND source != 'CORTEX_TRAJECTORY_SOURCE_CLI'
           ORDER BY last_modified_time DESC
           LIMIT ?`,
        )
        .all(overfetch);
      const rows: AntigravitySummaryRow[] = [];
      for (const raw of rawRows) {
        const parsed = AntigravitySummaryRowSchema.safeParse(raw);
        if (parsed.success) rows.push(parsed.data);
      }
      return rows;
    } catch {
      return [];
    } finally {
      db.close();
    }
  }

  async #load(limit: number, signal: AbortSignal): Promise<readonly AntigravityConversation[]> {
    signal.throwIfAborted();
    const rows = this.#readRows(limit);
    if (rows.length === 0) return [];

    const projectFolders = new Map<string, string | undefined>();
    const results: AntigravityConversation[] = [];

    for (const row of rows) {
      signal.throwIfAborted();
      if (results.length >= limit) break;

      const annotation = await readConversationAnnotation(this.#dir, row.conversation_id, signal);
      signal.throwIfAborted();
      if (annotation?.archived === true) continue;

      let cwd = firstWorkspacePath(row.workspace_uris);
      if (!cwd && this.#projectsDir && row.project_id && SAFE_ID_RE.test(row.project_id)) {
        if (projectFolders.has(row.project_id)) {
          cwd = projectFolders.get(row.project_id);
        } else {
          cwd = await readProjectFolder(this.#projectsDir, row.project_id, signal);
          signal.throwIfAborted();
          projectFolders.set(row.project_id, cwd);
        }
      }

      const title = resolveConversationTitle({
        title: annotation?.title || row.title,
        preview: row.preview,
        cwd,
        id: row.conversation_id,
      });
      const status = normalizeAntigravityStatus(row.status, row.not_fully_idle);

      results.push({
        id: row.conversation_id,
        title,
        ...(cwd ? { cwd } : {}),
        status,
        lastModifiedTime: row.last_modified_time,
      });
    }

    return results;
  }
}

/** Finds the Antigravity Desktop window (preferring the focused one if several are open). */
export function findAntigravityWindow(
  windows: readonly WindowInfo[],
  apps: readonly string[] = DEFAULT_ANTIGRAVITY_APPS,
): WindowInfo | undefined {
  const allowed = new Set(apps.map((a) => a.toLowerCase()));
  const matches = windows.filter((w) => allowed.has(w.app.toLowerCase()));
  return matches.find((w) => w.focused) ?? matches[0];
}

/**
 * Matches Antigravity Electron's window title (`<title> - <project> - Antigravity`, truncated at
 * 25 characters with `"..."` or `"…"`) against a conversation title.
 */
export function matchesTruncatedWindowTitle(
  windowTitle: string,
  conversationTitle: string,
): boolean {
  const rawWindow = windowTitle.trim();
  const conv = conversationTitle.trim();
  if (!rawWindow || !conv) return false;
  if (rawWindow.toLowerCase() === "antigravity") return false;

  const stripped = rawWindow.replace(/^\[[^\]]+\]\s*/, "").trim();
  if (!stripped || stripped.toLowerCase() === "antigravity") return false;

  const convLower = conv.toLowerCase();
  const strippedLower = stripped.toLowerCase();

  if (stripped.endsWith("...") || stripped.endsWith("…")) {
    const prefix = stripped.slice(0, stripped.endsWith("...") ? -3 : -1).trimEnd();
    if (prefix.length < 3) return false;
    const prefixLower = prefix.toLowerCase();
    return (
      convLower.startsWith(prefixLower) ||
      prefixLower.startsWith(`${convLower} - `) ||
      prefixLower === `${convLower} -` ||
      convLower === prefixLower
    );
  }

  return strippedLower === convLower || strippedLower.startsWith(`${convLower} - `);
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new CancelledError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CancelledError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const DEFAULT_PICKER_KEY: KeyCombo = parseCombo("ctrl+k") ?? { modifiers: ["ctrl"], key: "k" };
const RETURN_KEY: KeyCombo = { modifiers: [], key: "Return" };
const ESCAPE_KEY: KeyCombo = { modifiers: [], key: "Escape" };
const VERIFY_POLL_MS = 100;
const RETRY_DISMISS_DELAY_MS = 200;

export interface AntigravityDesktopOptions {
  readonly apps?: readonly string[];
  readonly limit?: number;
  readonly pickerKey?: KeyCombo;
  readonly focusDelayMs?: number;
  readonly pickerDelayMs?: number;
  readonly pickerSubmitDelayMs?: number;
  readonly verifyTimeoutMs?: number;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

interface AntigravityMeta {
  readonly unambiguousCurrent: boolean;
}

/** Antigravity Desktop conversations, paired to its Electron window and focused via quick-picker. */
export class AntigravityDesktopProvider implements SessionProvider {
  readonly id = "antigravity-desktop";
  readonly kind = "antigravity conversation";
  readonly aliases = [
    "antigravity",
    "antigravity desktop",
    "antigravity app",
    "anti gravity",
    "anti gravity desktop",
  ] as const;
  readonly #source: AntigravityConversationSource;
  readonly #apps: readonly string[];
  readonly #limit: number;
  readonly #pickerKey: KeyCombo;
  readonly #focusDelayMs: number;
  readonly #pickerDelayMs: number;
  readonly #pickerSubmitDelayMs: number;
  readonly #verifyTimeoutMs: number;
  readonly #sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(source: AntigravityConversationSource, options: AntigravityDesktopOptions = {}) {
    this.#source = source;
    this.#apps = options.apps ?? DEFAULT_ANTIGRAVITY_APPS;
    this.#limit = options.limit ?? 8;
    this.#pickerKey = options.pickerKey ?? DEFAULT_PICKER_KEY;
    this.#focusDelayMs = options.focusDelayMs ?? 100;
    this.#pickerDelayMs = options.pickerDelayMs ?? 400;
    this.#pickerSubmitDelayMs = options.pickerSubmitDelayMs ?? 450;
    this.#verifyTimeoutMs = options.verifyTimeoutMs ?? 1_500;
    this.#sleep = options.sleep ?? defaultSleep;
  }

  async sessions(request: SessionListRequest): Promise<readonly AgentSession[]> {
    const win = findAntigravityWindow(request.windows, this.#apps);
    if (!win) return [];
    const conversations = await this.#source.conversations(this.#limit, request.signal);
    const matchingIndices: number[] = [];
    for (let i = 0; i < conversations.length; i++) {
      const conv = conversations[i];
      if (conv && matchesTruncatedWindowTitle(win.title, conv.title)) {
        matchingIndices.push(i);
      }
    }
    const firstMatch = matchingIndices[0];
    return conversations.map((c, index): AgentSession => {
      const isFirstMatch = firstMatch === index;
      const meta: AntigravityMeta = {
        unambiguousCurrent: matchingIndices.length === 1 && isFirstMatch,
      };
      return {
        provider: this.id,
        id: c.id,
        title: c.title,
        ...(c.cwd ? { cwd: c.cwd } : {}),
        status: c.status,
        ...(isFirstMatch ? { current: true } : {}),
        windowId: win.id,
        meta,
      };
    });
  }

  async #drivePicker(
    title: string,
    context: SessionFocusContext,
    pickerDelayMs: number,
    submitDelayMs: number,
  ): Promise<void> {
    await context.desktop.keyboard.press([this.#pickerKey], context.signal);
    if (pickerDelayMs > 0) {
      await this.#sleep(pickerDelayMs, context.signal);
    }
    await context.desktop.keyboard.type(title, context.signal);
    if (submitDelayMs > 0) {
      await this.#sleep(submitDelayMs, context.signal);
    }
    await context.desktop.keyboard.press([RETURN_KEY], context.signal);
  }

  async #verifyTitle(
    windowId: number,
    expectedTitle: string,
    context: SessionFocusContext,
  ): Promise<{ readonly matched: boolean; readonly title: string }> {
    const deadline = performance.now() + this.#verifyTimeoutMs;
    const maxChecks = Math.max(1, Math.ceil(this.#verifyTimeoutMs / VERIFY_POLL_MS) + 1);
    let lastTitle = "";
    for (let check = 0; check < maxChecks; check++) {
      const windows = await context.desktop.wm.windows(context.signal);
      const current =
        windows.find((w) => w.id === windowId) ?? findAntigravityWindow(windows, this.#apps);
      lastTitle = current?.title ?? "";
      if (current && matchesTruncatedWindowTitle(current.title, expectedTitle)) {
        return { matched: true, title: lastTitle };
      }
      if (check + 1 >= maxChecks || performance.now() >= deadline) break;
      await this.#sleep(VERIFY_POLL_MS, context.signal);
    }
    return { matched: false, title: lastTitle };
  }

  async focus(session: AgentSession, context: SessionFocusContext): Promise<void> {
    const win = findAntigravityWindow(context.windows, this.#apps);
    if (!win) throw new Error(`Antigravity window not found for "${session.title}"`);
    const wasFocused = win.focused;
    if (!wasFocused) {
      await context.desktop.wm.command(wmCommands.focusWindow(win.id), context.signal);
    }
    const meta = session.meta as AntigravityMeta | undefined;
    if (session.current && meta?.unambiguousCurrent) return;
    if (!wasFocused && this.#focusDelayMs > 0) {
      await this.#sleep(this.#focusDelayMs, context.signal);
    }

    await this.#drivePicker(session.title, context, this.#pickerDelayMs, this.#pickerSubmitDelayMs);
    if (this.#verifyTimeoutMs <= 0) return;

    const firstCheck = await this.#verifyTitle(win.id, session.title, context);
    if (firstCheck.matched) return;

    // Picker may have raced with focus or search RPC: dismiss any open modal and retry once.
    await context.desktop.keyboard.press([ESCAPE_KEY], context.signal);
    await this.#sleep(RETRY_DISMISS_DELAY_MS, context.signal);
    await this.#drivePicker(
      session.title,
      context,
      this.#pickerDelayMs + 150,
      this.#pickerSubmitDelayMs + 200,
    );

    const retryCheck = await this.#verifyTitle(win.id, session.title, context);
    if (retryCheck.matched) return;

    await context.desktop.keyboard.press([ESCAPE_KEY], context.signal);
    const shown = retryCheck.title ? ` (still showing "${retryCheck.title}")` : "";
    throw new Error(`Antigravity did not switch to "${session.title}"${shown}`);
  }
}
