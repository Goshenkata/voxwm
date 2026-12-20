/**
 * Shared read-only helpers for Antigravity's `conversation_summaries.db` (used by both the `agy`
 * CLI and Antigravity Desktop). Reads titles, folders, status and annotation flags only — never
 * reads tokens, keys, cookies or conversation message contents.
 */
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { clip } from "../integrations/types.ts";

/** Validated row from Antigravity's `conversation_summaries` SQLite table. */
export const AntigravitySummaryRowSchema = z.object({
  conversation_id: z.string().min(1),
  title: z.string().default(""),
  preview: z.string().default(""),
  workspace_uris: z.string().default(""),
  status: z.string().default(""),
  source: z.string().default(""),
  project_id: z.string().default(""),
  not_fully_idle: z.union([z.number(), z.boolean()]).default(0),
  last_modified_time: z.string().default(""),
});

export type AntigravitySummaryRow = z.infer<typeof AntigravitySummaryRowSchema>;

const WorkspaceUrisSchema = z.array(z.string());

/** Default busy timeout (ms) when opening WAL-mode SQLite databases read-only. */
export const DEFAULT_SQLITE_TIMEOUT_MS = 1_000;

/** Opens an Antigravity SQLite database read-only with a busy timeout, returning undefined on missing/unreadable DBs. */
export function openReadOnlyDb(
  dbPath: string,
  timeoutMs = DEFAULT_SQLITE_TIMEOUT_MS,
): DatabaseSync | undefined {
  try {
    return new DatabaseSync(dbPath, { readOnly: true, timeout: timeoutMs });
  } catch {
    return undefined;
  }
}

/** Extracts the first workspace filesystem path from a JSON array of `file://` URIs. */
export function firstWorkspacePath(workspaceUrisJson: string): string | undefined {
  const trimmed = workspaceUrisJson.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = WorkspaceUrisSchema.safeParse(JSON.parse(trimmed));
    if (!parsed.success || parsed.data.length === 0) return undefined;
    const first = parsed.data[0];
    if (!first) return undefined;
    return first.startsWith("file://") ? fileURLToPath(first) : first;
  } catch {
    return undefined;
  }
}

/** Normalizes Antigravity's `CASCADE_RUN_STATUS_*` enum and `not_fully_idle` flag into a short tag. */
export function normalizeAntigravityStatus(
  status: string,
  notFullyIdle: number | boolean,
): "running" | "canceling" | "idle" {
  const upper = status.toUpperCase();
  if (upper === "CASCADE_RUN_STATUS_CANCELING") return "canceling";
  if (
    upper === "CASCADE_RUN_STATUS_RUNNING" ||
    upper === "CASCADE_RUN_STATUS_BUSY" ||
    notFullyIdle === 1 ||
    notFullyIdle === true
  ) {
    return "running";
  }
  return "idle";
}

/** Picks a display title: explicit title → clipped first-line preview → folder name → short UUID. */
export function resolveConversationTitle(options: {
  readonly title?: string | undefined;
  readonly preview?: string | undefined;
  readonly cwd?: string | undefined;
  readonly id: string;
}): string {
  const title = options.title?.trim();
  if (title) return title;
  const preview = options.preview?.split(/\r?\n/, 1)[0]?.replace(/\s+/g, " ").trim();
  if (preview) return clip(preview, 60);
  const folder = options.cwd ? basename(options.cwd) : "";
  if (folder) return folder;
  return options.id.slice(0, 8);
}

export interface ConversationAnnotation {
  readonly archived: boolean;
  readonly title?: string | undefined;
}

const ARCHIVED_RE = /^archived:\s*true\b/m;
const TITLE_RE = /^title:\s*"((?:[^"\\]|\\.)*)"/m;

/** Parses the text-format protobuf `annotations/<id>.pbtxt` for archived flag and custom title. */
export function parseAnnotationPbtxt(text: string): ConversationAnnotation {
  const archived = ARCHIVED_RE.test(text);
  const match = TITLE_RE.exec(text);
  const title = match?.[1]?.replace(/\\(["\\])/g, "$1").trim();
  return { archived, ...(title ? { title } : {}) };
}

/** Reads `<dir>/annotations/<id>.pbtxt` if present; returns undefined when missing or unreadable. */
export async function readConversationAnnotation(
  dir: string,
  conversationId: string,
  signal: AbortSignal,
): Promise<ConversationAnnotation | undefined> {
  if (!/^[a-zA-Z0-9_-]+$/.test(conversationId)) return undefined;
  try {
    const raw = await readFile(join(dir, "annotations", `${conversationId}.pbtxt`), {
      encoding: "utf8",
      signal,
    });
    return parseAnnotationPbtxt(raw);
  } catch {
    return undefined;
  }
}
