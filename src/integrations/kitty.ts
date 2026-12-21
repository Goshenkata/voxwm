/**
 * kitty terminals: where each one is, what it's running, its last command and the end of its
 * output. Read through kitty's remote control (kitty.conf: `allow_remote_control socket-only`
 * and `listen_on unix:${XDG_RUNTIME_DIR}/kitty`), with kitty's own `kitten @` tool.
 */
import { execFile } from "node:child_process";
import { glob, readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { contractHome } from "../config/paths.ts";
import type { Desktop, WindowInfo } from "../desktop/types.ts";
import { wmCommands } from "../desktop/wm-commands.ts";
import type { RunningProgram, TerminalInspector } from "./dictation.ts";
import { type CommandHistory, NO_COMMAND_HISTORY } from "./history.ts";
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
export type KittyTab = z.infer<typeof KittyTab>;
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
  /** Focuses a kitty pane/window by its kitty window id. */
  focusWindow(socket: string, window: number, signal: AbortSignal): Promise<void>;
  /** Focuses a kitty tab by its kitty tab id. */
  focusTab(socket: string, tab: number, signal: AbortSignal): Promise<void>;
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

  async focusWindow(socket: string, window: number, signal: AbortSignal): Promise<void> {
    await this.#kittenAt(socket, ["focus-window", "--match", `id:${window}`], signal);
  }

  async focusTab(socket: string, tab: number, signal: AbortSignal): Promise<void> {
    await this.#kittenAt(socket, ["focus-tab", "--match", `id:${tab}`], signal);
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
  /** Frequent shell-history commands listed under the focused terminal (0 disables). */
  readonly historyCommands: number;
}

const DEFAULT_LIMITS: KittyViewLimits = {
  outputLines: 10,
  otherOutputLines: 3,
  lineLength: 120,
  historyCommands: 15,
};

export interface KittyInstance {
  readonly socket: string;
  readonly pid: number | undefined;
  readonly osWindows: readonly KittyOsWindow[];
}

/** Every kitty instance that answers on a remote-control socket (stale sockets are skipped). */
export async function kittyInstances(
  remote: KittyRemote,
  signal: AbortSignal,
): Promise<KittyInstance[]> {
  const sockets = await remote.sockets(signal);
  const instances = await Promise.all(
    sockets.map(async (socket): Promise<KittyInstance | undefined> => {
      const osWindows = await remote.list(socket, signal).catch(() => undefined);
      if (!osWindows) return undefined; // a stale socket from a closed kitty
      return { socket, osWindows, pid: await remote.pid(socket, osWindows) };
    }),
  );
  return instances.filter((i) => i !== undefined);
}

/** Reads kitty state for real; logs focus commands instead of switching tabs or panes. */
export function dryRunKittyRemote(real: KittyRemote, log: (line: string) => void): KittyRemote {
  return {
    sockets: (signal) => real.sockets(signal),
    pid: (socket, list) => real.pid(socket, list),
    list: (socket, signal) => real.list(socket, signal),
    text: (socket, window, extent, signal) => real.text(socket, window, extent, signal),
    focusWindow: async (socket, window) => log(`kitty: focus-window id:${window} (${socket})`),
    focusTab: async (socket, tab) => log(`kitty: focus-tab id:${tab} (${socket})`),
  };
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
  instances: readonly KittyInstance[],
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

export interface KittyPaneLocation {
  readonly pid: number;
  readonly windowId: number;
  readonly socket: string;
  readonly os: KittyOsWindow;
  readonly tab: KittyTab;
  readonly pane: KittyWindow;
}

/**
 * Shared helper for terminal-based integrations and session providers (Claude Code, Gemini CLI,
 * agy…). Memoizes `kitten @ ls` briefly so one view call runs it once across all consumers.
 */
export interface KittyTerminalHelper {
  instances(signal: AbortSignal): Promise<readonly KittyInstance[]>;
  /** Finds every kitty window/tab/pane whose pane pid or foreground pid is in `pids`. */
  locatePids(
    pids: ReadonlySet<number>,
    windows: readonly WindowInfo[],
    signal: AbortSignal,
  ): Promise<Map<number, KittyPaneLocation>>;
  /** Focuses the kitty tab/pane for `location`, then focuses its window-manager window. */
  focus(
    location: KittyPaneLocation,
    desktop: Desktop,
    windows: readonly WindowInfo[],
    signal: AbortSignal,
  ): Promise<void>;
}

/** Pairs a set of process ids with their kitty OS window (WM window id), tab, and pane. */
export function locatePidsInKitty(
  pids: ReadonlySet<number>,
  windows: readonly WindowInfo[],
  instances: readonly KittyInstance[],
): Map<number, KittyPaneLocation> {
  const found = new Map<number, KittyPaneLocation>();
  if (pids.size === 0 || instances.length === 0) return found;
  const pairs = pairKitty(windows, instances);
  for (const [windowId, { socket, os }] of pairs) {
    for (const tab of os.tabs) {
      for (const pane of tab.windows) {
        const candidates = [
          ...(pane.pid !== undefined ? [pane.pid] : []),
          ...(pane.foreground_processes ?? [])
            .map((p) => p.pid)
            .filter((p): p is number => p !== undefined),
        ];
        for (const pid of candidates) {
          if (pids.has(pid) && !found.has(pid))
            found.set(pid, { pid, windowId, socket, os, tab, pane });
        }
      }
    }
  }
  return found;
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

const DEFAULT_CACHE_TTL_MS = 300;
const FETCH_TIMEOUT_MS = 1_500;

/** Memoized kitty instance discovery + PID-to-pane lookup + tab/pane/WM focus helper. */
export class KittyHelper implements KittyTerminalHelper {
  readonly #remote: KittyRemote;
  readonly #ttlMs: number;
  #generation = 0;
  #cached: { readonly at: number; readonly instances: readonly KittyInstance[] } | undefined;
  #pending: Promise<readonly KittyInstance[]> | undefined;

  constructor(remote: KittyRemote, ttlMs = DEFAULT_CACHE_TTL_MS) {
    this.#remote = remote;
    this.#ttlMs = ttlMs;
  }

  async instances(signal: AbortSignal): Promise<readonly KittyInstance[]> {
    signal.throwIfAborted();
    if (this.#cached && performance.now() - this.#cached.at < this.#ttlMs)
      return this.#cached.instances;
    if (!this.#pending) {
      const gen = this.#generation;
      const fetchPromise = kittyInstances(this.#remote, AbortSignal.timeout(FETCH_TIMEOUT_MS)).then(
        (instances) => {
          if (this.#generation === gen) {
            this.#cached = { at: performance.now(), instances };
            this.#pending = undefined;
          }
          return instances;
        },
        (error) => {
          if (this.#generation === gen) this.#pending = undefined;
          throw error;
        },
      );
      // Prevent unhandled rejections if every caller waiting on this shared fetch aborts first.
      fetchPromise.catch(() => {});
      this.#pending = fetchPromise;
    }
    return raceAbort(this.#pending, signal);
  }

  async locatePids(
    pids: ReadonlySet<number>,
    windows: readonly WindowInfo[],
    signal: AbortSignal,
  ): Promise<Map<number, KittyPaneLocation>> {
    if (pids.size === 0) return new Map();
    const instances = await this.instances(signal);
    return locatePidsInKitty(pids, windows, instances);
  }

  async focus(
    location: KittyPaneLocation,
    desktop: Desktop,
    windows: readonly WindowInfo[],
    signal: AbortSignal,
  ): Promise<void> {
    this.#generation++;
    this.#cached = undefined;
    this.#pending = undefined;
    if (!location.tab.is_active)
      await this.#remote.focusTab(location.socket, location.tab.id, signal);
    if (!location.pane.is_active || !location.tab.is_active)
      await this.#remote.focusWindow(location.socket, location.pane.id, signal);
    const wmWindow = windows.find((w) => w.id === location.windowId);
    if (!wmWindow?.focused)
      await desktop.wm.command(wmCommands.focusWindow(location.windowId), signal);
  }
}

export class KittyIntegration implements WindowIntegration, TerminalInspector {
  readonly id = "kitty";
  readonly #remote: KittyRemote;
  readonly #limits: KittyViewLimits;
  readonly #instances: (signal: AbortSignal) => Promise<readonly KittyInstance[]>;
  readonly #history: CommandHistory;

  constructor(
    remote: KittyRemote,
    limits: Partial<KittyViewLimits> = {},
    helper?: Pick<KittyTerminalHelper, "instances">,
    history: CommandHistory = NO_COMMAND_HISTORY,
  ) {
    this.#remote = remote;
    this.#limits = { ...DEFAULT_LIMITS, ...limits };
    this.#instances = helper ? (s) => helper.instances(s) : (s) => kittyInstances(remote, s);
    this.#history = history;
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
    const where = pane.cwd ? contractHome(pane.cwd) : undefined;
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
    if (focused && this.#limits.historyCommands > 0) {
      const top = await this.#history.topCommands(this.#limits.historyCommands).catch(() => []);
      if (top.length > 0) lines.push(`common commands: ${top.join(", ")}`);
    }
    return lines;
  }
}
