import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { Executor } from "../src/actions/executor.ts";
import { actionHandlers } from "../src/actions/handlers.ts";
import { parseCombo } from "../src/actions/keys.ts";
import { StepSchema } from "../src/actions/schema.ts";
import { parseConfig } from "../src/config/load.ts";
import { VoiceTargets } from "../src/integrations/dictation.ts";
import {
  cleanFileQuery,
  exactFileMatch,
  NO_EDITORS,
  pairVsCode,
  SocketVsCodeBridge,
  type VsCodeBridge,
  VsCodeEditors,
  type VsCodeInstance,
  VsCodeIntegration,
  type VsCodeState,
  type VsCodeSymbol,
  viewLines,
} from "../src/integrations/vscode.ts";
import { installVsCodeExtension } from "../src/integrations/vscode-install.ts";
import { toUtterance } from "../src/intent/normalize.ts";
import { BUILTIN_RULES, RuleResolver } from "../src/intent/rules.ts";
import { fakeApps, fakeBrowser, fakeDesktop, resolveContext, windowInfo } from "./helpers.ts";

const signal = () => new AbortController().signal;
const ROOT = "/home/me/proj";

function state(partial: Partial<VsCodeState> = {}): VsCodeState {
  return {
    pid: 1,
    focused: true,
    folders: [ROOT],
    workspaceName: "proj",
    editors: [
      {
        label: "rounds.ts",
        path: `${ROOT}/src/daemon/rounds.ts`,
        kind: "file",
        active: true,
        dirty: false,
        column: 1,
      },
      {
        label: "match.ts",
        path: `${ROOT}/src/util/match.ts`,
        kind: "file",
        active: false,
        dirty: true,
        column: 2,
      },
      {
        label: "Claude Code",
        path: "",
        kind: "webview",
        viewType: "mainThreadWebview-claudeVSCodePanel",
        active: false,
        dirty: false,
        column: 1,
      },
    ],
    active: { path: `${ROOT}/src/daemon/rounds.ts`, line: 12 },
    ...partial,
  };
}

const instance = (partial: Partial<VsCodeState> = {}, socket = "/s/1"): VsCodeInstance => ({
  socket,
  state: state(partial),
});

const FILES = [
  `${ROOT}/README.md`,
  `${ROOT}/docs/README.md`,
  `${ROOT}/src/daemon/rounds.ts`,
  `${ROOT}/src/daemon/daemon.ts`,
  `${ROOT}/src/util/match.ts`,
  `${ROOT}/src/main.ts`,
];

function fakeBridge(instances: VsCodeInstance[], symbols: VsCodeSymbol[] = []) {
  const calls: string[] = [];
  const bridge: VsCodeBridge = {
    instances: async () => instances,
    files: async () => FILES,
    symbols: async (_i, query) => {
      calls.push(`symbols ${query}`);
      return symbols;
    },
    open: async (i, target) => void calls.push(`open ${i.socket} ${JSON.stringify(target)}`),
    focusChat: async (i, command) => void calls.push(`focus ${i.socket} ${command}`),
  };
  return { bridge, calls };
}

const code = (partial: Partial<Parameters<typeof windowInfo>[0]> = {}) =>
  windowInfo({
    id: 5,
    app: "com.microsoft.VSCode",
    title: "rounds.ts - proj - Visual Studio Code",
    focused: true,
    ...partial,
  });

describe("pairing windows with VS Code instances", () => {
  it("pairs by the title's active file and folder", () => {
    const a = instance({}, "/s/a");
    const b = instance(
      {
        folders: ["/home/me/other"],
        workspaceName: "other",
        active: { path: "/home/me/other/app.py", line: 1 },
        focused: false,
      },
      "/s/b",
    );
    const w1 = code({ id: 1, focused: false, title: "app.py - other - Visual Studio Code" });
    const w2 = code({ id: 2 });
    const pairs = pairVsCode([w1, w2], [a, b]);
    expect(pairs.get(1)).toBe(b);
    expect(pairs.get(2)).toBe(a);
  });

  it("ignores the dirty dot, other apps, and unmatched instances", () => {
    const w = code({ title: "● rounds.ts - proj - Visual Studio Code" });
    const other = windowInfo({ id: 9, app: "firefox", title: "rounds.ts - proj" });
    const pairs = pairVsCode([other, w], [instance()]);
    expect([...pairs.keys()]).toEqual([5]);
    expect(pairVsCode([w], [instance({ workspaceName: "zzz", folders: ["/x/zzz"] })]).size).toBe(1); // lone pair
  });

  it("does not pair two windows with one instance, or a different folder among several", () => {
    const w = code({ title: "main.ts - elsewhere - Visual Studio Code" });
    const pairs = pairVsCode([w], [instance({}, "/s/a"), instance({}, "/s/b")]);
    expect(pairs.size).toBe(0);
  });

  it("pairs a chat panel window by the active tab's name", () => {
    const chat = instance({
      activeTab: { label: "Claude Code", path: "", kind: "webview", active: true, dirty: false },
      active: undefined,
    });
    const pairs = pairVsCode(
      [code({ title: "Claude Code - proj - Visual Studio Code" })],
      [chat, instance({}, "/s/2")],
    );
    expect(pairs.get(5)).toBe(chat);
  });

  it("pairs a window without a folder", () => {
    const welcome = instance({ folders: [], workspaceName: "", editors: [], active: undefined });
    const pairs = pairVsCode(
      [code({ title: "Welcome - Visual Studio Code" })],
      [welcome, instance({}, "/s/2")],
    );
    expect(pairs.get(5)).toBe(welcome);
  });
});

describe("view lines", () => {
  it("shows the folder, the current editor first with its line, and dirty marks", () => {
    expect(viewLines(state(), { editors: 8, titleLength: 60 }, ["claudeVSCodePanel"])).toEqual([
      "folder: /home/me/proj",
      "editor: src/daemon/rounds.ts [current:12]",
      "editor: src/util/match.ts *",
      "editor: Claude Code (chat)",
    ]);
  });

  it("caps the editors", () => {
    const lines = viewLines(state(), { editors: 1, titleLength: 60 }, ["claudeVSCodePanel"]);
    expect(lines.at(-1)).toBe("… 2 more editors");
  });

  it("describes only VS Code windows, and nothing when the extension is not there", async () => {
    const { bridge } = fakeBridge([instance()]);
    const integration = new VsCodeIntegration(bridge);
    const ff = windowInfo({ id: 2, app: "firefox", title: "x" });
    const lines = await integration.describe({
      windows: [ff, code()],
      focused: code(),
      signal: signal(),
    });
    expect([...lines.keys()]).toEqual([5]);
    const none = await new VsCodeIntegration(fakeBridge([]).bridge).describe({
      windows: [code()],
      focused: code(),
      signal: signal(),
    });
    expect(none.size).toBe(0);
    const failing: VsCodeBridge = {
      ...bridge,
      instances: async () => Promise.reject(new Error("x")),
    };
    expect(
      (
        await new VsCodeIntegration(failing).describe({
          windows: [code()],
          focused: code(),
          signal: signal(),
        })
      ).size,
    ).toBe(0);
  });
});

describe("file names", () => {
  it.each([
    ["rounds dot ts", "rounds.ts"],
    ["the readme", "readme"],
    ["match . ts", "match.ts"],
    ["src slash main dot ts", "src/main.ts"],
    ["my file", "my"],
    ["foo underscore bar", "foo_bar"],
  ])("%j → %j", (said, query) => expect(cleanFileQuery(said)).toBe(query));
});

describe("VsCodeEditors", () => {
  const request = () => ({ windows: [code()], focused: code(), signal: signal() });

  it("opens the best matching file, preferring open ones and shallow paths", async () => {
    const { bridge, calls } = fakeBridge([instance()]);
    const editors = new VsCodeEditors(bridge);
    expect(await editors.openFile("rounds.ts", 40, request())).toBe("src/daemon/rounds.ts");
    expect(calls).toEqual([
      `open /s/1 {"path":"${ROOT}/src/daemon/rounds.ts","line":40,"viewColumn":1}`,
    ]);
    calls.length = 0;
    await editors.openFile("readme", undefined, request());
    expect(calls).toEqual([`open /s/1 {"path":"${ROOT}/README.md"}`]);
    calls.length = 0;
    await editors.openFile("match", undefined, request());
    expect(calls[0]).toContain('"viewColumn":2'); // switches in the group where it is open
  });

  it("fails clearly when no file matches or no window is connected", async () => {
    const { bridge } = fakeBridge([instance()]);
    await expect(
      new VsCodeEditors(bridge).openFile("zzzqqq", undefined, request()),
    ).rejects.toThrow(/no file/);
    await expect(new VsCodeEditors(fakeBridge([]).bridge).goToLine(3, request())).rejects.toThrow(
      /no VS Code window/,
    );
  });

  it("knows whether a file exists, only while a VS Code window is focused", async () => {
    const { bridge } = fakeBridge([instance()]);
    const editors = new VsCodeEditors(bridge);
    expect(await editors.hasFile("main.ts", request())).toBe(true);
    expect(await editors.hasFile("firefox", request())).toBe(false);
    const ff = windowInfo({ id: 2, app: "firefox", focused: true });
    expect(await editors.hasFile("main.ts", { windows: [ff], focused: ff, signal: signal() })).toBe(
      false,
    );
  });

  it("goes to a line of the current editor and to a symbol", async () => {
    const hit: VsCodeSymbol = {
      name: "runRounds",
      container: "",
      kind: "Function",
      path: `${ROOT}/src/daemon/rounds.ts`,
      line: 160,
    };
    const { bridge, calls } = fakeBridge([instance()], [hit, { ...hit, name: "other", line: 1 }]);
    const editors = new VsCodeEditors(bridge);
    await editors.goToLine(120, request());
    expect(await editors.goToSymbol("run rounds", request())).toContain("runRounds");
    expect(calls).toEqual([
      'open /s/1 {"line":120}',
      "symbols run rounds",
      `open /s/1 {"path":"${ROOT}/src/daemon/rounds.ts","line":160}`,
    ]);
  });

  it("uses the lone or focused instance when no window pairs", async () => {
    const a = instance({ focused: false }, "/s/a");
    const b = instance({ focused: true, workspaceName: "zz", folders: ["/zz"] }, "/s/b");
    const { bridge, calls } = fakeBridge([a, b]);
    const odd = code({ title: "something else" });
    await new VsCodeEditors(bridge).goToLine(1, { windows: [odd], focused: odd, signal: signal() });
    expect(calls[0]).toContain("/s/b");
  });
});

describe("rules", () => {
  const resolver = new RuleResolver(BUILTIN_RULES);
  async function plan(raw: string, focusedApp = "com.microsoft.VSCode") {
    const win = windowInfo({
      id: 5,
      app: focusedApp,
      title: "rounds.ts - proj - Visual Studio Code",
      focused: true,
    });
    const { bridge } = fakeBridge([instance()]);
    const context = { ...resolveContext([win]), editors: new VsCodeEditors(bridge) };
    const intent = await resolver.resolve(toUtterance(raw), context);
    return intent?.kind === "plan" ? intent.plan.steps : undefined;
  }

  it("opens a file by spoken name, even when it looks like a web address", async () => {
    expect(await plan("Open rounds.ts.")).toEqual([{ action: "open_file", file: "rounds.ts" }]);
    expect(await plan("open the readme")).toEqual([{ action: "open_file", file: "readme" }]);
    expect(await plan("open match dot ts at line 20")).toEqual([
      { action: "open_file", file: "match.ts", line: 20 },
    ]);
    expect(await plan("switch to the file daemon.ts")).toEqual([
      { action: "open_file", file: "daemon.ts" },
    ]);
  });

  it("goes to a line and to a symbol", async () => {
    expect(await plan("go to line 120")).toEqual([{ action: "go_to_line", line: 120 }]);
    expect(await plan("go to line twelve")).toEqual([{ action: "go_to_line", line: 12 }]);
    expect(await plan("go to the function runRounds")).toEqual([
      { action: "go_to_symbol", symbol: "runRounds" },
    ]);
  });

  it("lets an app or a workspace win over a similarly named file", async () => {
    const win = windowInfo({
      id: 5,
      app: "com.microsoft.VSCode",
      title: "rounds.ts - proj - Visual Studio Code",
      focused: true,
    });
    const { bridge } = fakeBridge([instance()]);
    const files = {
      ...bridge,
      files: async () => [`${ROOT}/src/firefox.ts`, `${ROOT}/src/workspace.ts`],
    };
    const context = { ...resolveContext([win]), editors: new VsCodeEditors(files) };
    const run = async (raw: string) => {
      const intent = await resolver.resolve(toUtterance(raw), context);
      return intent?.kind === "plan" ? intent.plan.steps[0]?.action : undefined;
    };
    expect(await run("open firefox")).toBe("launch");
    expect(await run("open firefox.ts")).toBe("open_file");
    expect(await run("open file firefox")).toBe("open_file");
    expect(await run("go to workspace 2")).toBe("focus_workspace");
  });

  it("leaves everything else alone", async () => {
    expect((await plan("open firefox"))?.[0]?.action).not.toBe("open_file");
    expect(await plan("open rounds.ts", "firefox")).toEqual([
      { action: "open_url", url: "rounds.ts", new_tab: true },
    ]);
    expect(await plan("go to line 5", "firefox")).toBeUndefined();
  });
});

describe("actions", () => {
  it("validates the steps", () => {
    expect(StepSchema.safeParse({ action: "open_file", file: "a.ts", line: 3 }).success).toBe(true);
    expect(StepSchema.safeParse({ action: "open_file", file: "" }).success).toBe(false);
    expect(StepSchema.safeParse({ action: "go_to_line", line: 0 }).success).toBe(false);
    expect(StepSchema.safeParse({ action: "go_to_symbol", symbol: "x" }).success).toBe(true);
  });

  it("runs them through the executor against the focused window's editor", async () => {
    const win = code({ id: 5 });
    const { desktop } = fakeDesktop([win]);
    const { bridge, calls } = fakeBridge([instance()]);
    const executor = new Executor({
      desktop,
      apps: fakeApps().apps,
      locator: { locate: async () => undefined },
      browser: fakeBrowser().browser,
      editors: new VsCodeEditors(bridge),
      handlers: actionHandlers,
      policy: { confirm: "risky", terminals: [] },
      confirm: async () => false, // would cancel: these steps must not ask
      notify: () => {},
      launchWaitMs: 0,
    });
    await executor.execute(
      {
        steps: [
          { action: "open_file", file: "daemon.ts", line: 5 },
          { action: "go_to_line", line: 9 },
        ],
        origin: "planner",
        request: "x",
      },
      signal(),
    );
    expect(calls).toEqual([
      `open /s/1 {"path":"${ROOT}/src/daemon/daemon.ts","line":5}`,
      'open /s/1 {"line":9}',
    ]);
  });

  it("says the integration is off without editors", async () => {
    await expect(
      NO_EDITORS.openFile("a", undefined, { windows: [], focused: undefined, signal: signal() }),
    ).rejects.toThrow(/off/);
  });
});

describe("the Claude Code panel's dictation", () => {
  const voice = (mode: "off" | "chat_tab" | "always") => ({
    mode,
    focusCommand: "claude-vscode.focus",
    viewTypes: ["claudeVSCodePanel"],
    toggle: parseCombo("ctrl+d"),
    after: [parseCombo("Return")].flatMap((c) => c ?? []),
    cancel: [parseCombo("Escape")].flatMap((c) => c ?? []),
    focusDelayMs: 0,
  });
  const chatOpen = (): Partial<VsCodeState> => ({
    editors: [
      {
        label: "Claude Code",
        path: "",
        kind: "webview",
        viewType: "mainThreadWebview-claudeVSCodePanel",
        active: true,
        dirty: false,
      },
    ],
    activeTab: {
      label: "Claude Code",
      path: "",
      kind: "webview",
      viewType: "mainThreadWebview-claudeVSCodePanel",
      active: true,
      dirty: false,
    },
    active: undefined,
  });
  const win = () => code({ title: "Claude Code - proj - Visual Studio Code" });

  it("focuses the chat input, then toggles Ctrl+D, when the chat is the active tab", async () => {
    const { bridge, calls } = fakeBridge([instance(chatOpen())]);
    const target = await new VsCodeIntegration(bridge, {
      claudeVoice: voice("chat_tab"),
    }).voiceTarget(win(), signal());
    expect(target?.trigger).toEqual({ toggle: [parseCombo("ctrl+d")] });
    expect(target?.after).toHaveLength(1);
    expect(calls).toEqual(["focus /s/1 claude-vscode.focus"]);
  });

  it("stays out of the way in an editor (chat_tab), or when off", async () => {
    const { bridge, calls } = fakeBridge([instance({ activeTab: state().editors[0] })]);
    expect(
      await new VsCodeIntegration(bridge, { claudeVoice: voice("chat_tab") }).voiceTarget(
        code(),
        signal(),
      ),
    ).toBeUndefined();
    expect(
      await new VsCodeIntegration(bridge, { claudeVoice: voice("off") }).voiceTarget(
        code(),
        signal(),
      ),
    ).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("always mode focuses the chat from anywhere in the window", async () => {
    const { bridge, calls } = fakeBridge([instance()]);
    const target = await new VsCodeIntegration(bridge, {
      claudeVoice: voice("always"),
    }).voiceTarget(code(), signal());
    expect(target?.name).toContain("Claude Code");
    expect(calls).toHaveLength(1);
  });

  it("is found through VoiceTargets, after the configured rules", async () => {
    const { bridge } = fakeBridge([instance(chatOpen())]);
    const targets = new VoiceTargets(
      [],
      [],
      [new VsCodeIntegration(bridge, { claudeVoice: voice("chat_tab") })],
    );
    expect((await targets.voiceTarget(win(), signal()))?.name).toContain("VS Code");
    expect(await targets.voiceTarget(windowInfo({ app: "firefox" }), signal())).toBeUndefined();
  });
});

describe("the socket protocol", () => {
  let dir: string | undefined;
  let server: Server | undefined;
  afterEach(async () => {
    server?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function listen(handler: (request: { method: string; params: unknown }) => unknown) {
    dir = await mkdtemp(join(tmpdir(), "voxwm-vsc-test-"));
    const path = join(dir, "voxwm-vscode-42.sock");
    server = createServer((socket) => {
      createInterface({ input: socket }).once("line", (line) => {
        const reply = (() => {
          try {
            return { ok: true, result: handler(JSON.parse(line)) };
          } catch (error) {
            return { ok: false, error: String(error) };
          }
        })();
        socket.end(`${JSON.stringify(reply)}\n`);
      });
    });
    await new Promise<void>((resolve) => server?.listen(path, resolve));
    return path;
  }

  it("reads state, files, symbols and sends open and focus requests", async () => {
    const seen: unknown[] = [];
    await listen((r) => {
      seen.push(r);
      if (r.method === "state") return state();
      if (r.method === "files") return FILES;
      if (r.method === "symbols")
        return [{ name: "a", container: "", kind: "Function", path: "/x", line: 1 }];
      return {};
    });
    const bridge = new SocketVsCodeBridge(join(dir ?? "", "voxwm-vscode-*.sock"));
    const [found] = await bridge.instances(signal());
    expect(found?.state.workspaceName).toBe("proj");
    if (!found) throw new Error("no instance");
    expect(await bridge.files(found, signal())).toEqual(FILES);
    expect((await bridge.symbols(found, "a", signal()))[0]?.line).toBe(1);
    await bridge.open(found, { path: "/x", line: 3 }, signal());
    await bridge.focusChat(found, "claude-vscode.focus", signal());
    expect(seen.slice(-2)).toEqual([
      { method: "open", params: { path: "/x", line: 3 } },
      { method: "focusChat", params: { command: "claude-vscode.focus" } },
    ]);
  });

  it("skips stale sockets and reports the extension's errors", async () => {
    await listen(() => {
      throw new Error("boom");
    });
    const bridge = new SocketVsCodeBridge(join(dir ?? "", "voxwm-vscode-*.sock"));
    expect(await bridge.instances(signal())).toEqual([]); // state failed: not an instance
    await expect(
      bridge.open(
        { socket: join(dir ?? "", "voxwm-vscode-42.sock"), state: state() },
        {},
        signal(),
      ),
    ).rejects.toThrow(/boom/);
    expect(
      await new SocketVsCodeBridge(join(dir ?? "", "nothing-*.sock")).instances(signal()),
    ).toEqual([]);
  });
});

describe("exact file names", () => {
  const file = (shown: string, open = false) => ({
    path: `/p/${shown}`,
    shown,
    name: shown.split("/").at(-1) ?? shown,
    open,
    column: undefined,
    depth: shown.split("/").length,
  });
  const files = [
    file("scripts/bench-planner.ts"),
    file("src/intent/planner.ts"),
    file("README.md"),
    file("docs/deep/README.md"),
  ];

  it("prefers the exact name over a longer fuzzy one", () => {
    expect(exactFileMatch("planner dot ts", files)?.shown).toBe("src/intent/planner.ts");
    expect(exactFileMatch("the readme", files)?.shown).toBe("README.md");
    expect(exactFileMatch("planner", files)?.shown).toBe("src/intent/planner.ts");
  });

  it("leaves partial names and paths to the fuzzy match", () => {
    expect(exactFileMatch("plan", files)).toBeUndefined();
    expect(exactFileMatch("intent slash planner.ts", files)).toBeUndefined();
  });

  it("picks an open editor among several with the same name", () => {
    expect(exactFileMatch("readme", [file("README.md"), file("docs/README.md", true)])?.shown).toBe(
      "docs/README.md",
    );
  });
});

describe("settings and install", () => {
  it("has defaults and the example documents them", async () => {
    const raw = parse(await readFile(new URL("../config.example.yaml", import.meta.url), "utf8"));
    const config = parseConfig(raw);
    expect(config.integrations.vscode.enabled).toBe(true);
    expect(config.integrations.vscode.claude_voice.mode).toBe("chat_tab");
    expect(config.integrations.vscode.claude_voice.toggle).toBe("ctrl+d");
    expect(() =>
      parseConfig({ ...raw, integrations: { vscode: { claude_voice: { toggle: "nope nope" } } } }),
    ).toThrow();
    expect(await readFile(new URL("../config.example.yaml", import.meta.url), "utf8")).toContain(
      "claude_voice:",
    );
  });

  it("packs a .vsix and installs it with VS Code's own command", async () => {
    const dir = await mkdtemp(join(tmpdir(), "voxwm-vsc-ext-"));
    try {
      const { run } = await import("../src/util/process.ts");
      const calls: string[][] = [];
      const result = await installVsCodeExtension({
        code: "codium",
        extensionsDir: join(dir, "exts"),
        outDir: dir,
        run: async (command: string, args: readonly string[]) => {
          if (command === "bsdtar") return run(command, args);
          calls.push([command, ...args]);
        },
      });
      expect(result.id).toBe("voxwm.voxwm-vscode");
      expect(calls).toEqual([
        [
          "codium",
          "--extensions-dir",
          join(dir, "exts"),
          "--install-extension",
          result.vsix,
          "--force",
        ],
      ]);
      const entries = (await run("bsdtar", ["-tf", result.vsix])).toString().trim().split("\n");
      expect(entries.sort()).toEqual([
        "[Content_Types].xml",
        "extension.vsixmanifest",
        "extension/extension.js",
        "extension/package.json",
      ]);
      const manifest = (
        await run("bsdtar", ["-xOf", result.vsix, "extension.vsixmanifest"])
      ).toString();
      expect(manifest).toContain(`Version="${result.version}" Publisher="voxwm"`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
