/**
 * Builds a concise, bounded per-utterance STT context string from static prompt text plus live
 * desktop state (open windows, active agent sessions, open VS Code files, and installed apps).
 */
import { basename } from "node:path";
import type { AppCatalog } from "../apps/catalog.ts";
import type { WindowInfo, WindowManager } from "../desktop/types.ts";
import type { CommandHistory } from "../integrations/history.ts";
import type { VsCodeBridge } from "../integrations/vscode.ts";
import type { SessionServices } from "../sessions/types.ts";

export interface SttContextProvider {
  /** Returns a prompt/context hint for the next utterance, or undefined when empty. */
  build(signal?: AbortSignal): Promise<string | undefined>;
}

export const NO_STT_CONTEXT: SttContextProvider = {
  async build() {
    return undefined;
  },
};

export interface DesktopSttContextOptions {
  readonly basePrompt?: string | undefined;
  readonly apps: Pick<AppCatalog, "names">;
  readonly wm: Pick<WindowManager, "windows">;
  readonly sessions: Pick<SessionServices, "list">;
  readonly vscode?: Pick<VsCodeBridge, "instances"> | undefined;
  /** Dictation target names (e.g. "Claude Code", "Antigravity"). */
  readonly voiceTargetNames?: readonly string[] | undefined;
  /** Frequent shell-history commands injected when a terminal window is focused. */
  readonly commandHistory?: CommandHistory | undefined;
  /** Window app names treated as terminals (from safety.terminals). */
  readonly terminalApps?: readonly string[] | undefined;
  readonly maxChars?: number | undefined;
  readonly maxApps?: number | undefined;
  readonly maxSessions?: number | undefined;
  readonly maxCommands?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

const APP_ID_ALIASES: Readonly<Record<string, string>> = {
  "com.microsoft.vscode": "VS Code",
  "code-oss": "VS Code",
  vscodium: "VSCodium",
  "com.anthropic.claude": "Claude Desktop",
  "antigravity-app": "Antigravity",
  antigravity: "Antigravity",
};

function cleanWindowApp(app: string): string {
  const trimmed = app.trim();
  if (!trimmed) return "";
  const mapped = APP_ID_ALIASES[trimmed.toLowerCase()];
  if (mapped) return mapped;
  // Reverse-DNS ids like "org.mozilla.firefox" -> "firefox"
  if (trimmed.includes(".") && !trimmed.includes(" ")) {
    return trimmed.split(".").at(-1) ?? trimmed;
  }
  return trimmed;
}

function normalizeKey(term: string): string {
  return term
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function cleanTerm(term: string, maxLen = 36): string | undefined {
  const s = term.replace(/\s+/g, " ").trim();
  if (!s || s.length > maxLen) return undefined;
  return s;
}

/**
 * Collects live desktop vocabulary (focused/open apps, active agent sessions, open VS Code files,
 * and installed desktop apps) into a compact context string suitable for Qwen3-ASR or Whisper.
 */
export class DesktopSttContextProvider implements SttContextProvider {
  readonly #options: DesktopSttContextOptions;

  constructor(options: DesktopSttContextOptions) {
    this.#options = options;
  }

  async build(signal?: AbortSignal): Promise<string | undefined> {
    const maxChars = this.#options.maxChars ?? 600;
    const maxApps = this.#options.maxApps ?? 25;
    const maxSessions = this.#options.maxSessions ?? 8;
    const timeout = AbortSignal.timeout(this.#options.timeoutMs ?? 250);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

    const base = this.#options.basePrompt?.trim() ?? "";
    const seen = new Set<string>();
    const addKey = (text: string) => {
      const k = normalizeKey(text);
      if (k) seen.add(k);
    };

    // Track terms already mentioned in the base prompt so we don't repeat them.
    const baseLower = base.toLowerCase();
    const terms: string[] = [];
    const pushTerm = (raw: string | undefined, maxLen = 36) => {
      if (!raw) return;
      const cleaned = cleanTerm(raw, maxLen);
      if (!cleaned) return;
      const key = normalizeKey(cleaned);
      if (!key || seen.has(key)) return;
      if (baseLower.includes(cleaned.toLowerCase())) {
        addKey(cleaned);
        return;
      }
      seen.add(key);
      terms.push(cleaned);
    };

    // 1. Voice targets (always relevant: Claude Code, Claude Desktop, Antigravity, …).
    for (const target of this.#options.voiceTargetNames ?? []) pushTerm(target);

    // 2. Open windows (focused first) + live agent sessions + open VS Code files.
    let windows: readonly WindowInfo[] = [];
    try {
      windows = await this.#options.wm.windows(combined);
    } catch {
      windows = [];
    }

    const sortedWindows = [...windows].sort((a, b) => Number(b.focused) - Number(a.focused));
    for (const w of sortedWindows) pushTerm(cleanWindowApp(w.app));

    // When a terminal is focused, prioritize the user's frequent shell commands so STT recognizes
    // CLI tools like paru, agy, btop, fastfetch, etc.
    const maxCommands = this.#options.maxCommands ?? 12;
    const focused = sortedWindows.find((w) => w.focused);
    const terminalSet = new Set((this.#options.terminalApps ?? []).map((t) => t.toLowerCase()));
    const terminalFocused =
      focused !== undefined &&
      (terminalSet.has(focused.app.toLowerCase()) ||
        terminalSet.has(cleanWindowApp(focused.app).toLowerCase()));
    if (terminalFocused && this.#options.commandHistory && maxCommands > 0) {
      const commands = await this.#options.commandHistory.topCommands(maxCommands).catch(() => []);
      for (const cmd of commands) pushTerm(cmd, 32);
    }

    const [sessionEntries, vscodeInstances] = await Promise.all([
      this.#options.sessions.list({ windows, signal: combined }).catch(() => []),
      this.#options.vscode ? this.#options.vscode.instances(combined).catch(() => []) : [],
    ]);

    let sessionCount = 0;
    for (const entry of sessionEntries) {
      if (sessionCount >= maxSessions) break;
      for (const alias of entry.provider.aliases ?? []) pushTerm(alias);
      if (entry.session.title) {
        pushTerm(entry.session.title, 40);
        sessionCount++;
      }
    }

    // Open VS Code editor file basenames (e.g. "handlers.ts", "daemon.ts").
    for (const inst of vscodeInstances) {
      for (const editor of inst.state.editors.slice(0, 8)) {
        if (editor.kind === "file" && editor.path) {
          pushTerm(basename(editor.path), 36);
        }
      }
    }

    // 3. Installed desktop applications (up to maxApps).
    if (maxApps > 0) {
      let addedApps = 0;
      for (const name of this.#options.apps.names()) {
        if (addedApps >= maxApps) break;
        const before = terms.length;
        pushTerm(name, 28);
        if (terms.length > before) addedApps++;
      }
    }

    if (terms.length === 0) return base || undefined;

    const cleanBase = base.replace(/[.,;:\s]+$/, "");
    const prefix = cleanBase ? `${cleanBase}, ` : "";
    const budget = maxChars - prefix.length;
    if (budget <= 0) return base.slice(0, maxChars) || undefined;

    const fitted: string[] = [];
    let used = 0;
    for (const term of terms) {
      const sep = fitted.length === 0 ? 0 : 2; // ", "
      if (used + sep + term.length > budget) break;
      fitted.push(term);
      used += sep + term.length;
    }

    if (fitted.length === 0) return base || undefined;
    return `${prefix}${fitted.join(", ")}`;
  }
}
