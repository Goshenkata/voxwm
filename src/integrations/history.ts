/**
 * Read-only shell history command extractor. Reads only executable names (never arguments,
 * paths, environment variables, or secrets) to give the planner and STT awareness of the CLI
 * tools the user actually runs when a terminal is focused.
 */
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CommandHistory {
  /** Most frequently used CLI command names (lowercase/original spelling), newest/most frequent first. */
  topCommands(limit?: number): Promise<readonly string[]>;
}

export const NO_COMMAND_HISTORY: CommandHistory = {
  async topCommands() {
    return [];
  },
};

/** Shell builtins and ubiquitous single-word noise that don't help disambiguate CLI tools. */
const TRIVIAL_COMMANDS = new Set([
  "cd",
  "ls",
  "ll",
  "la",
  "pwd",
  "echo",
  "printf",
  "clear",
  "exit",
  "logout",
  "history",
  "export",
  "unset",
  "set",
  "source",
  "sudo",
  "doas",
  "env",
  "rm",
  "cp",
  "mv",
  "mkdir",
  "rmdir",
  "cat",
  "touch",
  "true",
  "false",
  "which",
  "type",
  "alias",
  "unalias",
  "bg",
  "fg",
  "jobs",
  "kill",
  "sleep",
  "test",
  "read",
  "for",
  "if",
  "while",
  "then",
  "else",
  "fi",
  "done",
  "do",
  "case",
  "esac",
  "in",
  "function",
]);

/** Bare executable name: 2–32 chars, starts with a letter, no slashes/quotes/secret-like punctuation. */
const COMMAND_NAME = /^[a-zA-Z][a-zA-Z0-9._-]{1,31}$/;

/** Extracts a single bare command name from one bash, zsh, or fish history line, or undefined. */
export function extractHistoryCommand(line: string): string | undefined {
  let trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return undefined;
  // Zsh extended history: ": 1700000000:0;paru -Syu"
  const zsh = /^:\s*\d+:\d+;(.*)$/.exec(trimmed);
  if (zsh) trimmed = (zsh[1] ?? "").trim();
  // Fish history: "- cmd: paru -Syu" (ignore "when:" / "paths:" metadata lines)
  if (trimmed.startsWith("- cmd:")) trimmed = trimmed.slice(6).trim();
  else if (/^(?:when|paths):/.test(trimmed)) return undefined;

  const tokens = trimmed.split(/\s+/);
  let i = 0;
  // Skip leading env assignments (FOO=bar) and wrappers (sudo/doas/env/time/nohup).
  while (i < tokens.length) {
    const tok = tokens[i] ?? "";
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      i++;
      continue;
    }
    if (tok === "sudo" || tok === "doas" || tok === "env" || tok === "time" || tok === "nohup") {
      i++;
      while (i < tokens.length && (tokens[i] ?? "").startsWith("-")) i++;
      continue;
    }
    break;
  }
  const cmd = tokens[i];
  if (!cmd || !COMMAND_NAME.test(cmd)) return undefined;
  if (TRIVIAL_COMMANDS.has(cmd.toLowerCase())) return undefined;
  return cmd;
}

/** Counts bare command names across shell history text and returns the top `limit` by frequency. */
export function parseShellHistory(text: string, limit = 15): string[] {
  if (limit <= 0 || !text) return [];
  const counts = new Map<string, { label: string; count: number; lastSeen: number }>();
  const lines = text.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const cmd = extractHistoryCommand(lines[idx] ?? "");
    if (!cmd) continue;
    const key = cmd.toLowerCase();
    const prev = counts.get(key);
    if (prev) {
      prev.count++;
      prev.lastSeen = idx;
      prev.label = cmd;
    } else {
      counts.set(key, { label: cmd, count: 1, lastSeen: idx });
    }
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count || b.lastSeen - a.lastSeen)
    .slice(0, limit)
    .map((entry) => entry.label);
}

/** Default shell history locations (read-only), honoring $HISTFILE first when set. */
export function defaultHistoryPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = homedir();
  const candidates = [
    ...(env.HISTFILE ? [env.HISTFILE] : []),
    join(home, ".bash_history"),
    join(home, ".zsh_history"),
    join(home, ".local", "share", "fish", "fish_history"),
  ];
  return [...new Set(candidates)];
}

/** Reads and caches top CLI command names from the user's shell history file(s) by mtime. */
export class ShellCommandHistory implements CommandHistory {
  readonly #paths: readonly string[];
  readonly #maxBytes: number;
  #cached: { key: string; commands: readonly string[] } | undefined;

  constructor(paths: readonly string[] = defaultHistoryPaths(), maxBytes = 512 * 1024) {
    this.#paths = paths;
    this.#maxBytes = maxBytes;
  }

  async topCommands(limit = 15): Promise<readonly string[]> {
    if (limit <= 0) return [];
    const existing: { path: string; mtimeMs: number; size: number }[] = [];
    for (const path of this.#paths) {
      const info = await stat(path).catch(() => undefined);
      if (info?.isFile() && info.size > 0) {
        existing.push({ path, mtimeMs: info.mtimeMs, size: info.size });
      }
    }
    if (existing.length === 0) return [];
    const key = existing.map((e) => `${e.path}:${e.mtimeMs}:${e.size}`).join("|");
    if (this.#cached?.key === key) return this.#cached.commands.slice(0, limit);

    const chunks = await Promise.all(
      existing.map(async ({ path, size }) => {
        const raw = await readFile(path, "utf8").catch(() => "");
        return size > this.#maxBytes ? raw.slice(-this.#maxBytes) : raw;
      }),
    );
    const commands = parseShellHistory(chunks.join("\n"), 50);
    this.#cached = { key, commands };
    return commands.slice(0, limit);
  }
}
