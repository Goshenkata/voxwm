/**
 * kitty terminals: where each one is, what it's running, its last command and the end of its
 * output. Read through kitty's remote control (kitty.conf: `allow_remote_control socket-only`
 * and `listen_on unix:${XDG_RUNTIME_DIR}/kitty`), with kitty's own `kitten @` tool.
 */
import { execFile } from "node:child_process";
import { glob, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { z } from "zod";
import type { WindowInfo } from "../desktop/types.ts";
import type { RunningProgram, TerminalInspector } from "./dictation.ts";
import { clip, type ViewRequest, type WindowIntegration } from "./types.ts";

const run = promisify(execFile);

const KittyWindow = z.object({
  id: z.number(),
  title: z.string(),
  pid: z.number().optional(),
  cwd: z.string().optional(),
  is_active: z.boolean().optional(),
  is_focused: z.boolean().optional(),
  at_prompt: z.boolean().optional(),
  in_alternate_screen: z.boolean().optional(),
  last_reported_cmdline: z.string().optional(),
  last_cmd_exit_status: z.number().optional(),
  foreground_processes: z
    .array(z.object({ cmdline: z.array(z.string()), pid: z.number().optional() }))
    .optional(),
});
const KittyTab = z.object({
  id: z.number(),
  title: z.string(),
  is_active: z.boolean().optional(),
  windows: z.array(KittyWindow),
});
const KittyOsWindow = z.object({
  id: z.number(),
  is_focused: z.boolean().optional(),
  tabs: z.array(KittyTab),
});
const KittyList = z.array(KittyOsWindow);

export type KittyWindow = z.infer<typeof KittyWindow>;
export type KittyOsWindow = z.infer<typeof KittyOsWindow>;

/** What voxwm asks of a running kitty. */
export interface KittyRemote {
  /** Sockets of the kitty instances that allow remote control. */
  sockets(signal: AbortSignal): Promise<string[]>;
  /** The kitty process behind a socket, to pair it with window-manager windows. */
  pid(socket: string, list: readonly KittyOsWindow[]): Promise<number | undefined>;
  list(socket: string, signal: AbortSignal): Promise<KittyOsWindow[]>;
  /** A window's text: the last command's output, or what's on screen. */
  text(
    socket: string,
    window: number,
    extent: "last_cmd_output" | "screen",
    signal: AbortSignal,
  ): Promise<string>;
}

/** Talks to kitty with `kitten @ --to unix:<socket> …`. */
export class KittenRemote implements KittyRemote {
  readonly #pattern: string;
  readonly #kitten: string;

  /** `pattern` is a glob such as "${XDG_RUNTIME_DIR}/kitty-*"; environment variables expand. */
  constructor(pattern: string, kitten = "kitten") {
    this.#pattern = pattern.replace(/\$\{(\w+)\}|\$(\w+)/g, (_, a, b) => process.env[a ?? b] ?? "");
    this.#kitten = kitten;
  }

  async sockets(): Promise<string[]> {
    const found: string[] = [];
    for await (const path of glob(this.#pattern)) found.push(path);
    return found;
  }

  async pid(socket: string, list: readonly KittyOsWindow[]): Promise<number | undefined> {
    // listen_on appends kitty's pid ("kitty-1234"); otherwise a shell's parent is kitty.
    const suffix = /-(\d+)$/.exec(socket)?.[1];
    if (suffix) return Number(suffix);
    const shell = list[0]?.tabs[0]?.windows[0]?.pid;
    if (shell === undefined) return undefined;
    const stat = await readFile(`/proc/${shell}/stat`, "utf8").catch(() => "");
    // Fields after the command name, which is in parentheses and may hold spaces.
    const parent = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1];
    return parent ? Number(parent) : undefined;
  }

  async list(socket: string, signal: AbortSignal): Promise<KittyOsWindow[]> {
    return KittyList.parse(JSON.parse(await this.#kittenAt(socket, ["ls"], signal)));
  }

  text(socket: string, window: number, extent: string, signal: AbortSignal): Promise<string> {
    return this.#kittenAt(
      socket,
      ["get-text", "--match", `id:${window}`, "--extent", extent],
      signal,
    );
  }

  async #kittenAt(socket: string, args: string[], signal: AbortSignal): Promise<string> {
    const { stdout } = await run(this.#kitten, ["@", "--to", `unix:${socket}`, ...args], {
      signal,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  }
}

export interface KittyViewLimits {
  /** Output lines under the focused terminal. */
  readonly outputLines: number;
  /** Output lines under other terminals. */
  readonly otherOutputLines: number;
  readonly lineLength: number;
}

const DEFAULT_LIMITS: KittyViewLimits = { outputLines: 10, otherOutputLines: 3, lineLength: 120 };

interface Instance {
  readonly socket: string;
  readonly pid: number | undefined;
  readonly osWindows: readonly KittyOsWindow[];
}

/** The active kitty window (split pane) of an OS window's active tab. */
function activeWindow(os: KittyOsWindow): KittyWindow | undefined {
  const tab = os.tabs.find((t) => t.is_active) ?? os.tabs[0];
  return tab?.windows.find((w) => w.is_active) ?? tab?.windows[0];
}

/**
 * Pairs window-manager windows with kitty OS windows: same process (when the window manager
 * reports pids), then the same title, since kitty titles its OS window after the active pane.
 */
export function pairKitty(
  windows: readonly WindowInfo[],
  instances: readonly Instance[],
): Map<number, { socket: string; os: KittyOsWindow }> {
  const pairs = new Map<number, { socket: string; os: KittyOsWindow }>();
  const taken = new Set<KittyOsWindow>();
  for (const window of windows) {
    const owners = instances.filter((i) =>
      window.pid !== undefined && i.pid !== undefined
        ? i.pid === window.pid
        : window.app === "kitty",
    );
    const candidates = owners.flatMap((i) =>
      i.osWindows.filter((os) => !taken.has(os)).map((os) => ({ socket: i.socket, os })),
    );
    const match =
      candidates.find(({ os }) => activeWindow(os)?.title === window.title) ??
      (candidates.length === 1 ? candidates[0] : undefined);
    if (match) {
      pairs.set(window.id, match);
      taken.add(match.os);
    }
  }
  return pairs;
}

const home = homedir();
const tilde = (path: string) => (path.startsWith(home) ? `~${path.slice(home.length)}` : path);

/** The last `count` non-empty lines, each shortened. */
function tail(text: string, count: number, length: number): string[] {
  if (count <= 0) return [];
  return text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "")
    .slice(-count)
    .map((line) => clip(line, length));
}

export class KittyIntegration implements WindowIntegration, TerminalInspector {
  readonly id = "kitty";
  readonly #remote: KittyRemote;
  readonly #limits: KittyViewLimits;

  constructor(remote: KittyRemote, limits: Partial<KittyViewLimits> = {}) {
    this.#remote = remote;
    this.#limits = { ...DEFAULT_LIMITS, ...limits };
  }

  /** Every kitty instance that answers on a remote-control socket. */
  async #instances(signal: AbortSignal): Promise<Instance[]> {
    const sockets = await this.#remote.sockets(signal);
    const instances = await Promise.all(
      sockets.map(async (socket): Promise<Instance | undefined> => {
        const osWindows = await this.#remote.list(socket, signal).catch(() => undefined);
        if (!osWindows) return undefined; // a stale socket from a closed kitty
        return { socket, osWindows, pid: await this.#remote.pid(socket, osWindows) };
      }),
    );
    return instances.filter((i) => i !== undefined);
  }

  async program(window: WindowInfo, signal: AbortSignal): Promise<RunningProgram | undefined> {
    const pair = pairKitty([window], await this.#instances(signal)).get(window.id);
    const pane = pair && activeWindow(pair.os);
    if (pane?.at_prompt !== false) return undefined;
    return {
      argv: pane.foreground_processes?.at(-1)?.cmdline ?? [],
      typed: pane.last_reported_cmdline,
    };
  }

  async describe({ windows, signal }: ViewRequest): Promise<Map<number, string[]>> {
    const instances = await this.#instances(signal);
    if (instances.length === 0) return new Map();
    const pairs = pairKitty(windows, instances);
    const lines = new Map<number, string[]>();
    await Promise.all(
      [...pairs].map(async ([id, { socket, os }]) => {
        const focused = windows.find((w) => w.id === id)?.focused === true;
        lines.set(id, await this.#describeOne(socket, os, focused, signal));
      }),
    );
    return lines;
  }

  async #describeOne(
    socket: string,
    os: KittyOsWindow,
    focused: boolean,
    signal: AbortSignal,
  ): Promise<string[]> {
    const { outputLines, otherOutputLines, lineLength } = this.#limits;
    const lines: string[] = [];
    if (os.tabs.length > 1)
      for (const [i, tab] of os.tabs.entries())
        lines.push(`tab ${i + 1}: ${clip(tab.title, 60)}${tab.is_active ? " [current]" : ""}`);
    const pane = activeWindow(os);
    if (!pane) return lines;
    const where = pane.cwd ? tilde(pane.cwd) : undefined;
    const count = focused ? outputLines : otherOutputLines;
    // What was typed (shell integration reports it), else the program in front.
    const program =
      pane.last_reported_cmdline || pane.foreground_processes?.at(-1)?.cmdline.join(" ");
    if (pane.at_prompt !== false) {
      // At the shell prompt: the last command and the end of its output.
      lines.push(`at the prompt${where ? ` in ${where}` : ""}`);
      if (pane.last_reported_cmdline) {
        const status = pane.last_cmd_exit_status;
        lines.push(
          `$ ${clip(pane.last_reported_cmdline, lineLength)}${status ? ` [exit ${status}]` : ""}`,
        );
        const output = await this.#remote
          .text(socket, pane.id, "last_cmd_output", signal)
          .catch(() => "");
        lines.push(...tail(output, count, lineLength).map((l) => `> ${l}`));
      }
    } else {
      // A program is running: what it is, and the bottom of the screen unless it's full-screen.
      lines.push(
        `running: ${clip(program ?? pane.title, lineLength)}${where ? ` in ${where}` : ""}`,
      );
      if (pane.in_alternate_screen) lines.push("(full-screen program)");
      else {
        const screen = await this.#remote.text(socket, pane.id, "screen", signal).catch(() => "");
        lines.push(...tail(screen, count, lineLength).map((l) => `> ${l}`));
      }
    }
    return lines;
  }
}
