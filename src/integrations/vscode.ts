/**
 * VS Code windows, through the voxwm companion extension (`extension-vscode/`). Each window's
 * extension listens on its own Unix socket and answers one JSON line per connection: open
 * editors, workspace folders, file names, symbols, and "open this file". This module pairs those
 * windows with the window manager's, shows folder and editors under them in the planner's view,
 * opens files and lines by spoken name, and starts the Claude Code panel's own dictation.
 */
import { glob } from "node:fs/promises";
import { createConnection } from "node:net";
import { basename, relative } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { KeyCombo } from "../actions/keys.ts";
import { contractHome } from "../config/paths.ts";
import type { WindowInfo } from "../desktop/types.ts";
import { FuzzyItemMatcher, type ItemMatcher } from "../util/match.ts";
import type { VoiceTarget } from "./dictation.ts";
import { clip, type ViewRequest, type WindowIntegration } from "./types.ts";

// ---- The companion extension's protocol -------------------------------------------------------

const Editor = z.object({
  label: z.string(),
  path: z.string(),
  kind: z.enum(["file", "webview", "other"]),
  viewType: z.string().optional(),
  active: z.boolean(),
  dirty: z.boolean(),
  column: z.number().optional(),
});
export type VsCodeEditor = z.infer<typeof Editor>;

export const VsCodeState = z.object({
  pid: z.number(),
  focused: z.boolean(),
  folders: z.array(z.string()),
  workspaceName: z.string().default(""),
  editors: z.array(Editor),
  activeTab: Editor.optional(),
  active: z.object({ path: z.string(), line: z.number() }).optional(),
});
export type VsCodeState = z.infer<typeof VsCodeState>;

const SymbolHit = z.object({
  name: z.string(),
  container: z.string(),
  kind: z.string(),
  path: z.string(),
  line: z.number(),
});
export type VsCodeSymbol = z.infer<typeof SymbolHit>;

const Reply = z.union([
  z.object({ ok: z.literal(true), result: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

export interface VsCodeInstance {
  readonly socket: string;
  readonly state: VsCodeState;
}

/** The connection to the extensions: faked in tests. */
export interface VsCodeBridge {
  /** Every window whose extension answers (stale sockets are skipped). */
  instances(signal: AbortSignal): Promise<VsCodeInstance[]>;
  files(instance: VsCodeInstance, signal: AbortSignal): Promise<string[]>;
  symbols(instance: VsCodeInstance, query: string, signal: AbortSignal): Promise<VsCodeSymbol[]>;
  open(
    instance: VsCodeInstance,
    target: { path?: string; line?: number; viewColumn?: number },
    signal: AbortSignal,
  ): Promise<void>;
  focusChat(instance: VsCodeInstance, command: string, signal: AbortSignal): Promise<void>;
}

const CALL_TIMEOUT_MS = 4_000;

async function call(
  socketPath: string,
  method: string,
  params: object,
  signal: AbortSignal,
): Promise<unknown> {
  const both = AbortSignal.any([signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]);
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    const fail = (error: unknown) => {
      socket.destroy();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    both.addEventListener("abort", () => fail(both.reason), { once: true });
    socket.on("error", fail);
    socket.on("connect", () => socket.write(`${JSON.stringify({ method, params })}\n`));
    createInterface({ input: socket }).once("line", (line) => {
      try {
        const reply = Reply.parse(JSON.parse(line));
        if (reply.ok) resolve(reply.result);
        else reject(new Error(reply.error));
      } catch (error) {
        reject(error);
      }
      socket.destroy();
    });
    socket.on("close", () => reject(new Error("VS Code closed the connection")));
  });
}

/** Talks to the extensions' sockets, found with a glob; environment variables expand. */
export class SocketVsCodeBridge implements VsCodeBridge {
  readonly #pattern: string;

  constructor(pattern: string) {
    this.#pattern = pattern.replace(/\$\{(\w+)\}|\$(\w+)/g, (_, a, b) => process.env[a ?? b] ?? "");
  }

  async instances(signal: AbortSignal): Promise<VsCodeInstance[]> {
    const sockets: string[] = [];
    for await (const path of glob(this.#pattern)) sockets.push(path);
    const found = await Promise.all(
      sockets.map(async (socket): Promise<VsCodeInstance | undefined> => {
        try {
          const state = VsCodeState.parse(await call(socket, "state", {}, signal));
          return { socket, state };
        } catch {
          return undefined; // a stale socket from a closed window
        }
      }),
    );
    return found.filter((i) => i !== undefined);
  }

  async files(instance: VsCodeInstance, signal: AbortSignal): Promise<string[]> {
    return z.array(z.string()).parse(await call(instance.socket, "files", {}, signal));
  }

  async symbols(instance: VsCodeInstance, query: string, signal: AbortSignal) {
    return z.array(SymbolHit).parse(await call(instance.socket, "symbols", { query }, signal));
  }

  async open(
    instance: VsCodeInstance,
    target: { path?: string; line?: number; viewColumn?: number },
    signal: AbortSignal,
  ): Promise<void> {
    await call(instance.socket, "open", target, signal);
  }

  async focusChat(instance: VsCodeInstance, command: string, signal: AbortSignal): Promise<void> {
    await call(instance.socket, "focusChat", { command }, signal);
  }
}

// ---- Pairing and view -------------------------------------------------------------------------

/** A window title starts with a dirty dot or star when the active file has unsaved changes. */
const stripDirty = (title: string) => title.replace(/^[●*]\s*/, "");

export const DEFAULT_VSCODE_APPS = ["com.microsoft.VSCode", "code-oss", "code", "vscodium"];

const isVsCodeWindow = (window: WindowInfo, apps: readonly string[]) =>
  apps.some((a) => a.toLowerCase() === window.app.toLowerCase());

/** How well a window's title fits an instance: its active file and folder names. */
function titleScore(window: WindowInfo, instance: VsCodeInstance): number {
  const title = stripDirty(window.title);
  const { state } = instance;
  let score = 0;
  // The title starts with the active tab's name (a file, or a panel such as the chat).
  const file = state.activeTab?.label || (state.active ? basename(state.active.path) : undefined);
  if (file) score += title.startsWith(`${file} - `) ? 2 : -1;
  const root = state.workspaceName || (state.folders[0] ? basename(state.folders[0]) : "");
  if (root) score += title.includes(` - ${root} - `) || title.endsWith(` - ${root}`) ? 2 : -2;
  else if (!file && /^welcome\b/i.test(title)) score += 1;
  if (state.focused && window.focused) score += 1;
  return score;
}

/**
 * Pairs window-manager windows with the extensions' windows by active file and folder name in the
 * title (the default `window.title`); a lone window with a lone instance pair regardless.
 */
export function pairVsCode(
  windows: readonly WindowInfo[],
  instances: readonly VsCodeInstance[],
  apps: readonly string[] = DEFAULT_VSCODE_APPS,
): Map<number, VsCodeInstance> {
  const mine = windows.filter((w) => isVsCodeWindow(w, apps));
  const scored = mine
    .flatMap((window) =>
      instances.map((instance) => ({ window, instance, score: titleScore(window, instance) })),
    )
    .filter((p) => p.score > 0)
    .sort((a, b) => b.score - a.score);
  const pairs = new Map<number, VsCodeInstance>();
  const used = new Set<VsCodeInstance>();
  for (const { window, instance } of scored) {
    if (pairs.has(window.id) || used.has(instance)) continue;
    pairs.set(window.id, instance);
    used.add(instance);
  }
  const [onlyWindow] = mine;
  const [onlyInstance] = instances;
  if (mine.length === 1 && instances.length === 1 && onlyWindow && onlyInstance)
    pairs.set(onlyWindow.id, onlyInstance);
  return pairs;
}

/** A path as shown: relative to its workspace folder, else with `~`. */
export function shownPath(path: string, folders: readonly string[]): string {
  const folder = folders.find((f) => path.startsWith(`${f}/`));
  return folder ? relative(folder, path) : contractHome(path);
}

export interface VsCodeViewLimits {
  readonly editors: number;
  readonly titleLength: number;
}

export interface ClaudeVoiceSettings {
  /** "chat_tab": only while the Claude Code panel is the active editor tab; "always"; "off". */
  readonly mode: "off" | "chat_tab" | "always";
  /** Command that focuses the chat's input before dictation starts. */
  readonly focusCommand: string;
  /** Substrings of the chat webview's view type. */
  readonly viewTypes: readonly string[];
  readonly toggle: KeyCombo | undefined;
  readonly after: readonly KeyCombo[];
  readonly cancel: readonly KeyCombo[];
  readonly focusDelayMs: number;
}

export interface VsCodeSettings {
  readonly apps: readonly string[];
  readonly view: VsCodeViewLimits;
  readonly claudeVoice: ClaudeVoiceSettings;
}

const DEFAULTS: VsCodeSettings = {
  apps: DEFAULT_VSCODE_APPS,
  view: { editors: 8, titleLength: 60 },
  claudeVoice: {
    mode: "off",
    focusCommand: "claude-vscode.focus",
    viewTypes: ["claudeVSCodePanel"],
    toggle: undefined,
    after: [],
    cancel: [],
    focusDelayMs: 300,
  },
};

const isChat = (editor: VsCodeEditor | undefined, viewTypes: readonly string[]) =>
  editor?.kind === "webview" && viewTypes.some((v) => editor.viewType?.includes(v));

export function viewLines(
  state: VsCodeState,
  limits: VsCodeViewLimits,
  viewTypes: readonly string[],
): string[] {
  const lines: string[] = [];
  if (state.folders.length)
    lines.push(`folder: ${state.folders.slice(0, 3).map(contractHome).join(", ")}`);
  const activePath = state.active?.path;
  const shown = state.editors
    .filter((e) => e.kind === "file" || isChat(e, viewTypes))
    .toSorted((a, b) => Number(b.active) - Number(a.active));
  for (const editor of shown.slice(0, limits.editors)) {
    const name =
      editor.kind === "file" ? shownPath(editor.path, state.folders) : `${editor.label} (chat)`;
    const current =
      editor.active && (editor.kind !== "file" || editor.path === activePath || !activePath);
    const line = editor.kind === "file" && current && state.active ? `:${state.active.line}` : "";
    lines.push(
      `editor: ${clip(name, limits.titleLength)}${editor.dirty ? " *" : ""}${current ? ` [current${line}]` : ""}`,
    );
  }
  const more = shown.length - limits.editors;
  if (more > 0) lines.push(`… ${more} more editors`);
  return lines;
}

export class VsCodeIntegration implements WindowIntegration {
  readonly id = "vscode";
  readonly #bridge: VsCodeBridge;
  readonly #settings: VsCodeSettings;

  constructor(bridge: VsCodeBridge, settings: Partial<VsCodeSettings> = {}) {
    this.#bridge = bridge;
    this.#settings = { ...DEFAULTS, ...settings };
  }

  async describe({ windows, signal }: ViewRequest): Promise<Map<number, string[]>> {
    const { apps, view, claudeVoice } = this.#settings;
    if (!windows.some((w) => isVsCodeWindow(w, apps))) return new Map();
    const instances = await this.#bridge.instances(signal).catch(() => []);
    const lines = new Map<number, string[]>();
    for (const [id, instance] of pairVsCode(windows, instances, apps))
      lines.set(id, viewLines(instance.state, view, claudeVoice.viewTypes));
    return lines;
  }

  async voiceTarget(window: WindowInfo, signal: AbortSignal): Promise<VoiceTarget | undefined> {
    const { apps, claudeVoice: voice } = this.#settings;
    if (voice.mode === "off" || !voice.toggle || !isVsCodeWindow(window, apps)) return undefined;
    const instances = await this.#bridge.instances(signal).catch(() => []);
    const instance = pairVsCode([window], instances, apps).get(window.id);
    if (!instance) return undefined;
    if (voice.mode === "chat_tab" && !isChat(instance.state.activeTab, voice.viewTypes))
      return undefined;
    // The dictation key is handled by the chat's own page; elsewhere Ctrl+D would edit text.
    await this.#bridge.focusChat(instance, voice.focusCommand, signal).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, voice.focusDelayMs));
    return {
      name: "Claude Code (VS Code)",
      trigger: { toggle: [voice.toggle] },
      after: voice.after,
      cancel: voice.cancel,
    };
  }
}

// ---- Actions ----------------------------------------------------------------------------------

export interface EditorRequest {
  readonly windows: readonly WindowInfo[];
  readonly focused: WindowInfo | undefined;
  readonly signal: AbortSignal;
}

/** What the rules and action handlers use; `NO_EDITORS` when the integration is off. */
export interface EditorServices {
  /** Whether this is a VS Code window. */
  handles(window: WindowInfo | undefined): boolean;
  /** Whether a file of this name exists in the focused VS Code window's workspace. */
  hasFile(query: string, request: EditorRequest): Promise<boolean>;
  /** Opens (or switches to) the best matching file, at `line` if given; returns what opened. */
  openFile(query: string, line: number | undefined, request: EditorRequest): Promise<string>;
  goToLine(line: number, request: EditorRequest): Promise<void>;
  goToSymbol(query: string, request: EditorRequest): Promise<string>;
}

export const NO_EDITORS: EditorServices = {
  handles: () => false,
  hasFile: async () => false,
  openFile: async () => {
    throw new Error("the VS Code integration is off");
  },
  goToLine: async () => {
    throw new Error("the VS Code integration is off");
  },
  goToSymbol: async () => {
    throw new Error("the VS Code integration is off");
  },
};

export interface FileCandidate {
  readonly path: string;
  /** Relative to its workspace folder. */
  readonly shown: string;
  readonly name: string;
  readonly open: boolean;
  readonly column: number | undefined;
  readonly depth: number;
}

/** "rounds dot ts" or "the readme" as a file name query. */
export function cleanFileQuery(query: string): string {
  return query
    .toLowerCase()
    .replace(/\b(?:the|a|file|tab)\b/g, " ")
    .replace(/\s+dot\s+/g, ".")
    .replace(/\s+slash\s+/g, "/")
    .replace(/\s+(?:underscore)\s+/g, "_")
    .replace(/\s+(?:dash|hyphen)\s+/g, "-")
    .replace(/\s*\.\s*/g, ".")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A file whose name is exactly what was said ("planner.ts", or "readme" for README.md) beats any
 * fuzzy match, which would otherwise pick bench-planner.ts. Among several, an open editor, then the
 * one nearest the folder's top.
 */
export function exactFileMatch(
  query: string,
  candidates: readonly FileCandidate[],
): FileCandidate | undefined {
  const wanted = cleanFileQuery(query);
  if (!wanted || wanted.includes("/")) return undefined;
  const stem = (name: string) => name.replace(/\.[^.]+$/, "");
  const same = candidates.filter((c) => {
    const name = c.name.toLowerCase();
    return name === wanted || (!wanted.includes(".") && stem(name) === wanted);
  });
  return same.sort((a, b) => Number(b.open) - Number(a.open) || a.depth - b.depth)[0];
}

export function fileCandidates(state: VsCodeState, paths: readonly string[]): FileCandidate[] {
  const openByPath = new Map(
    state.editors.filter((e) => e.kind === "file" && e.path).map((e) => [e.path, e]),
  );
  const all = new Set([...paths, ...openByPath.keys()]);
  return [...all].map((path) => {
    const shown = shownPath(path, state.folders);
    return {
      path,
      shown,
      name: basename(path),
      open: openByPath.has(path),
      column: openByPath.get(path)?.column,
      depth: shown.split("/").length,
    };
  });
}

export class VsCodeEditors implements EditorServices {
  readonly #bridge: VsCodeBridge;
  readonly #apps: readonly string[];
  readonly #files: ItemMatcher<FileCandidate>;
  readonly #symbols: ItemMatcher<VsCodeSymbol>;

  constructor(
    bridge: VsCodeBridge,
    options: { apps?: readonly string[]; fuzzyThreshold?: number } = {},
  ) {
    this.#bridge = bridge;
    this.#apps = options.apps ?? DEFAULT_VSCODE_APPS;
    const threshold = options.fuzzyThreshold ?? 0.35;
    this.#files = new FuzzyItemMatcher<FileCandidate>({
      threshold,
      cleanQuery: cleanFileQuery,
      fields: [
        { name: "name", weight: 3, get: (f) => f.name },
        { name: "shown", weight: 1, get: (f) => f.shown },
      ],
      // Among equally good names: an open editor, then the one nearest the folder's top.
      prefer: (f) => (f.open ? 10 : 0) - f.depth,
      tieSlack: 0.05,
    });
    this.#symbols = new FuzzyItemMatcher<VsCodeSymbol>({
      threshold: 0.4,
      fields: [
        { name: "name", weight: 3, get: (s) => s.name },
        { name: "container", weight: 1, get: (s) => s.container },
      ],
    });
  }

  handles(window: WindowInfo | undefined): boolean {
    return window !== undefined && isVsCodeWindow(window, this.#apps);
  }

  async #instance(request: EditorRequest): Promise<VsCodeInstance> {
    const instances = await this.#bridge.instances(request.signal);
    const pairs = pairVsCode(request.windows, instances, this.#apps);
    const byWindow = request.focused ? pairs.get(request.focused.id) : undefined;
    const found =
      byWindow ?? (instances.length === 1 ? instances[0] : instances.find((i) => i.state.focused));
    if (!found) throw new Error("no VS Code window is connected to voxwm");
    return found;
  }

  async #match(query: string, request: EditorRequest) {
    const instance = await this.#instance(request);
    const paths = await this.#bridge.files(instance, request.signal).catch(() => []);
    const candidates = fileCandidates(instance.state, paths);
    const file =
      exactFileMatch(query, candidates) ??
      (await this.#files.find(query, candidates, request.signal));
    return { instance, file };
  }

  async hasFile(query: string, request: EditorRequest): Promise<boolean> {
    if (!this.handles(request.focused)) return false;
    try {
      return (await this.#match(query, request)).file !== undefined;
    } catch {
      return false;
    }
  }

  async openFile(query: string, line: number | undefined, request: EditorRequest): Promise<string> {
    const { instance, file } = await this.#match(query, request);
    if (!file) throw new Error(`no file like "${query}" in VS Code`);
    await this.#bridge.open(
      instance,
      {
        path: file.path,
        ...(line !== undefined ? { line } : {}),
        ...(file.column !== undefined ? { viewColumn: file.column } : {}),
      },
      request.signal,
    );
    return file.shown;
  }

  async goToLine(line: number, request: EditorRequest): Promise<void> {
    await this.#bridge.open(await this.#instance(request), { line }, request.signal);
  }

  async goToSymbol(query: string, request: EditorRequest): Promise<string> {
    const instance = await this.#instance(request);
    const hits = await this.#bridge.symbols(instance, query, request.signal);
    const hit = (await this.#symbols.find(query, hits, request.signal)) ?? hits[0];
    if (!hit) throw new Error(`no symbol like "${query}"`);
    await this.#bridge.open(instance, { path: hit.path, line: hit.line }, request.signal);
    return `${hit.name} (${shownPath(hit.path, instance.state.folders)}:${hit.line})`;
  }
}
