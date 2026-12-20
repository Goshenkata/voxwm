import { spawn } from "node:child_process";
import { homedir } from "node:os";

export interface RunOptions {
  readonly signal?: AbortSignal;
  /** Written to the child's stdin, which is then closed. */
  readonly input?: Buffer | string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
}

export class CommandError extends Error {
  override name = "CommandError";
  readonly command: string;
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly stderr: string;

  constructor(command: string, args: readonly string[], exitCode: number | null, stderr: string) {
    const why = exitCode === null ? "was killed" : `exited with ${exitCode}`;
    super(`${command} ${why}${stderr ? `: ${stderr}` : ""}`);
    this.command = command;
    this.args = args;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

/**
 * Runs a program with an argument list (never through a shell) and resolves with its stdout.
 * Rejects with CommandError on a non-zero exit, and with an AbortError when `signal` fires.
 */
export function run(
  command: string,
  args: readonly string[],
  { signal, input, timeoutMs = 15_000, maxOutputBytes = 64 * 1024 * 1024 }: RunOptions = {},
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: timeoutMs,
      ...(signal ? { signal } : {}),
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxOutputBytes) child.kill();
      else stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(Buffer.concat(stdout));
      else reject(new CommandError(command, args, code, Buffer.concat(stderr).toString().trim()));
    });
    child.stdin.on("error", () => {}); // the child may exit before reading its input
    child.stdin.end(input);
  });
}

/** Starts a program that outlives voxwm (an app the user asked to open), in the home folder like
 * an app started from the desktop, not wherever voxwm happened to be started. */
export function launchDetached(command: string, args: readonly string[]): void {
  const child = spawn(command, args, { detached: true, stdio: "ignore", cwd: homedir() });
  child.on("error", () => {});
  child.unref();
}

/** Resolves true when `command` is found on PATH. */
export async function commandExists(command: string): Promise<boolean> {
  try {
    await run("sh", ["-c", 'command -v "$1"', "sh", command], { timeoutMs: 2_000 });
    return true;
  } catch {
    return false;
  }
}
