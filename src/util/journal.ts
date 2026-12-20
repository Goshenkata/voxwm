/**
 * Writes Pino JSON log lines to systemd-journald through `systemd-cat --level-prefix=true`,
 * mapping Pino levels to syslog priorities and stripping fields journald records natively
 * (`time`, `pid`, `hostname`, `level`). Degrades quietly to a no-op if `systemd-cat` is absent.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { Writable } from "node:stream";

const OMIT_FIELDS = new Set(["level", "time", "pid", "hostname", "msg"]);
const PLAIN_ID = /^[a-zA-Z0-9_-]+$/;

/** Maps a Pino numeric level to a syslog priority (RFC 5424) for `systemd-cat --level-prefix`. */
export function pinoLevelToSyslog(level: number): number {
  if (level >= 60) return 2; // crit (fatal)
  if (level >= 50) return 3; // err
  if (level >= 40) return 4; // warning
  if (level >= 30) return 6; // info
  return 7; // debug / trace
}

function formatValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Converts one Pino JSON line into a single-line `<priority>message key=val` string for
 * `systemd-cat --level-prefix=true`.
 */
export function formatJournalLine(rawLine: string): string {
  const trimmed = rawLine.trim();
  if (!trimmed) return "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return `<6>${trimmed.replace(/\r?\n/g, " ")}`;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return `<6>${trimmed.replace(/\r?\n/g, " ")}`;
  }
  const obj = parsed as Record<string, unknown>;
  const priority = typeof obj.level === "number" ? pinoLevelToSyslog(obj.level) : 6;
  const parts: string[] = [];
  if (typeof obj.msg === "string" && obj.msg.trim()) {
    parts.push(obj.msg.replace(/\r?\n/g, " "));
  }
  for (const [key, value] of Object.entries(obj)) {
    if (OMIT_FIELDS.has(key) || value === undefined) continue;
    const formatted =
      key === "req" && typeof value === "string" && PLAIN_ID.test(value)
        ? value
        : formatValue(value).replace(/\r?\n/g, " ");
    parts.push(`${key}=${formatted}`);
  }
  return `<${priority}>${parts.join(" ") || trimmed.replace(/\r?\n/g, " ")}`;
}

export interface JournalSink {
  readonly stream: Writable;
  close(): Promise<void>;
}

export interface JournalSinkOptions {
  /** Syslog identifier shown by `journalctl --user -t <identifier>`. */
  readonly identifier?: string;
  /** Command to spawn; defaults to `systemd-cat`. */
  readonly command?: string;
  /** Override args (used in tests). */
  readonly args?: readonly string[];
}

/**
 * Spawns `systemd-cat -t <identifier> --level-prefix=true` and returns a Pino-compatible Writable
 * stream plus an async `close()` hook that flushes and waits briefly for the child to exit.
 */
export function createJournalSink(options: JournalSinkOptions = {}): JournalSink {
  const identifier = options.identifier ?? "voxwm";
  const command = options.command ?? "systemd-cat";
  const args = options.args ? [...options.args] : ["-t", identifier, "--level-prefix=true"];

  let child: ChildProcess | undefined;
  let broken = false;
  let buffer = "";

  try {
    child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", () => {
      broken = true;
    });
    child.on("exit", () => {
      broken = true;
    });
    child.stdin?.on("error", () => {
      broken = true;
    });
  } catch {
    broken = true;
  }

  const writeLine = (line: string) => {
    if (broken || !child?.stdin || child.stdin.destroyed) return;
    const formatted = formatJournalLine(line);
    if (!formatted) return;
    try {
      child.stdin.write(`${formatted}\n`);
    } catch {
      broken = true;
    }
  };

  const stream = new Writable({
    write(chunk, _encoding, callback) {
      if (!broken) {
        buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          writeLine(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
        }
      }
      callback();
    },
    final(callback) {
      if (!broken && buffer.trim()) {
        writeLine(buffer);
        buffer = "";
      }
      callback();
    },
  });

  const close = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      if (stream.writableEnded) {
        resolve();
        return;
      }
      stream.end(() => resolve());
    });
    const proc = child;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        proc.kill();
        resolve();
      }, 500);
      proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        proc.stdin?.end();
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
  };

  return { stream, close };
}
