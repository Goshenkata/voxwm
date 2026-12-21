/**
 * End-to-end benchmark for complex multi-window, browser-reuse, and cross-app focus scenarios.
 * Runs the real RuleResolver -> OllamaPlanner (gemma4:e4b) -> Executor -> actionHandlers over a
 * stateful fake desktop, and verifies actual side effects (which window ID was closed or focused,
 * whether a duplicate browser was launched, and which window received typed input).
 *
 * Usage:
 *   node scripts/bench-complex.ts [model]
 */
import { Executor } from "../src/actions/executor.ts";
import { actionHandlers } from "../src/actions/handlers.ts";
import type { Step } from "../src/actions/schema.ts";
import type { AppCatalog, AppEntry } from "../src/apps/catalog.ts";
import { type BrowserName, type BrowserServices, NO_MEDIA, NO_PAGE } from "../src/browser/types.ts";
import { runRounds } from "../src/daemon/rounds.ts";
import type { Desktop, WindowInfo, WorkspaceInfo } from "../src/desktop/types.ts";
import { DesktopView } from "../src/integrations/view.ts";
import type { EditorServices } from "../src/integrations/vscode.ts";
import { toUtterance } from "../src/intent/normalize.ts";
import { OllamaPlanner } from "../src/intent/planner.ts";
import { IntentRouter, lazySnapshot } from "../src/intent/router.ts";
import { BUILTIN_RULES, RuleResolver } from "../src/intent/rules.ts";
import { OllamaClient } from "../src/llm/ollama.ts";
import { NO_SESSIONS } from "../src/sessions/registry.ts";

const model = process.argv[2] ?? "gemma4:e4b";
const ollamaUrl = process.env.OLLAMA_URL ?? "http://127.0.0.1:11434";

const APPS: readonly AppEntry[] = [
  {
    id: "firefox.desktop",
    name: "Firefox",
    keywords: ["browser", "web browser"],
    launch: { kind: "command", argv: ["firefox"] },
  },
  {
    id: "chromium.desktop",
    name: "Chromium",
    keywords: ["chrome"],
    launch: { kind: "command", argv: ["chromium"] },
  },
  {
    id: "kitty.desktop",
    name: "kitty",
    keywords: ["terminal"],
    launch: { kind: "command", argv: ["kitty"] },
  },
  {
    id: "code.desktop",
    name: "Visual Studio Code",
    keywords: ["vscode", "vs code", "code"],
    launch: { kind: "command", argv: ["code"] },
  },
];

function makeCatalog(launched: string[]): AppCatalog {
  const namesByRole: Record<string, string[]> = {
    firefox: ["firefox"],
    browser: ["firefox", "chromium"],
    "web browser": ["firefox", "chromium"],
    chromium: ["chromium"],
    chrome: ["chromium"],
    kitty: ["kitty"],
    terminal: ["kitty"],
    code: ["com.microsoft.VSCode", "code"],
    vscode: ["com.microsoft.VSCode", "code"],
    "vs code": ["com.microsoft.VSCode", "code"],
    "visual studio code": ["com.microsoft.VSCode", "code"],
  };
  return {
    find: (query) => {
      const q = query.trim().toLowerCase();
      return APPS.find(
        (a) => a.name.toLowerCase() === q || a.keywords.some((kw) => kw.toLowerCase() === q),
      );
    },
    names: () => APPS.map((a) => a.name),
    windowNames: (query) => namesByRole[query.trim().toLowerCase()] ?? [],
    launch: (app) => {
      launched.push(app.name);
    },
  };
}

interface WorldState {
  windows: WindowInfo[];
  workspaces: WorkspaceInfo[];
  closedIds: number[];
  focusedIds: number[];
  launchedApps: string[];
  openedUrls: { browser: BrowserName; url: string; newTab: boolean }[];
  searched: { browser: BrowserName; query: string }[];
  typed: { windowId: number | undefined; app: string | undefined; text: string }[];
  openedFiles: { file: string; focusedApp: string | undefined }[];
}

function makeWorld(
  initialWindows: readonly WindowInfo[],
  initialWorkspaces: readonly WorkspaceInfo[],
  connectedBrowsers: readonly BrowserName[] = ["firefox"],
) {
  const state: WorldState = {
    windows: initialWindows.map((w) => ({ ...w })),
    workspaces: initialWorkspaces.map((ws) => ({ ...ws })),
    closedIds: [],
    focusedIds: [],
    launchedApps: [],
    openedUrls: [],
    searched: [],
    typed: [],
    openedFiles: [],
  };

  const setFocused = (id: number) => {
    const target = state.windows.find((w) => w.id === id);
    if (!target) return;
    state.windows = state.windows.map((w) => ({ ...w, focused: w.id === id }));
    state.workspaces = state.workspaces.map((ws) => ({
      ...ws,
      focused: ws.name === target.workspace,
    }));
    state.focusedIds.push(id);
  };

  const desktop: Desktop = {
    id: "sway",
    wm: {
      name: "sway",
      windows: async () => state.windows,
      workspaces: async () => state.workspaces,
      focusedOutput: async () => ({
        name: "eDP-1",
        rect: { x: 0, y: 0, width: 1920, height: 1200 },
      }),
      variables: async () => ({}),
      command: async (cmd) => {
        const idKill = /^\[con_id=(\d+)\]\s+kill$/.exec(cmd);
        if (idKill) {
          const id = Number(idKill[1]);
          state.closedIds.push(id);
          state.windows = state.windows.filter((w) => w.id !== id);
          return;
        }
        if (cmd === "kill") {
          const focused = state.windows.find((w) => w.focused);
          if (focused) {
            state.closedIds.push(focused.id);
            state.windows = state.windows.filter((w) => w.id !== focused.id);
          }
          return;
        }
        const idFocus = /^\[con_id=(\d+)\]\s+focus$/.exec(cmd);
        if (idFocus) {
          setFocused(Number(idFocus[1]));
          return;
        }
        const dirFocus = /^focus (left|right|up|down)$/.exec(cmd);
        if (dirFocus) {
          const focused = state.windows.find((w) => w.focused);
          if (!focused) return;
          const siblings = state.windows.filter(
            (w) => w.workspace === focused.workspace && w.id !== focused.id,
          );
          const dir = dirFocus[1];
          const match = siblings.find((w) =>
            dir === "left"
              ? w.rect.x < focused.rect.x
              : dir === "right"
                ? w.rect.x > focused.rect.x
                : dir === "up"
                  ? w.rect.y < focused.rect.y
                  : w.rect.y > focused.rect.y,
          );
          if (match) setFocused(match.id);
          return;
        }
        const wsFocus = /^workspace number (\d+)$/.exec(cmd);
        if (wsFocus) {
          const name = wsFocus[1];
          state.workspaces = state.workspaces.map((ws) => ({ ...ws, focused: ws.name === name }));
          const win = state.windows.find((w) => w.workspace === name);
          if (win) setFocused(win.id);
        }
      },
    },
    keyboard: {
      press: async () => {},
      type: async (text) => {
        const focused = state.windows.find((w) => w.focused);
        state.typed.push({ windowId: focused?.id, app: focused?.app, text });
      },
      hold: async () => {},
      release: async () => {},
    },
    pointer: {
      moveTo: async () => {},
      click: async () => {},
      scroll: async () => {},
    },
    screen: { capture: async () => Buffer.from("jpeg") },
  };

  const browser: BrowserServices = {
    tabs: {
      connected: async () => connectedBrowsers,
      tabs: async () => [],
      activate: async () => {},
      activateNumber: async () => {},
      close: async () => {},
      open: async (name, url, newTab) => {
        state.openedUrls.push({ browser: name, url, newTab });
      },
      search: async (name, query) => {
        state.searched.push({ browser: name, query });
      },
      history: async () => 1,
    },
    matcher: { find: async () => undefined },
    strictMatcher: { find: async () => undefined },
    page: NO_PAGE,
    media: NO_MEDIA,
  };

  const editors: EditorServices = {
    handles: (win) => win?.app === "com.microsoft.VSCode",
    hasFile: async () => true,
    openFile: async (file, _line, ctx) => {
      state.openedFiles.push({ file, focusedApp: ctx.focused?.app });
      return file;
    },
    goToLine: async () => {},
    goToSymbol: async (q) => q,
  };

  const apps = makeCatalog(state.launchedApps);
  return { state, desktop, browser, editors, apps };
}

const ollama = new OllamaClient(ollamaUrl, "30m");

interface Scenario {
  readonly name: string;
  readonly request: string;
  readonly windows: readonly WindowInfo[];
  readonly workspaces: readonly WorkspaceInfo[];
  readonly check: (state: WorldState, steps: readonly Step[], origin: string) => string | undefined;
}

const ws = (num: number, focused = false): WorkspaceInfo => ({
  num,
  name: String(num),
  focused,
  visible: focused,
  output: "eDP-1",
});

const win = (partial: Partial<WindowInfo> & { id: number; app: string }): WindowInfo => ({
  title: partial.app,
  workspace: "1",
  focused: false,
  rect: { x: 0, y: 0, width: 1920, height: 1200 },
  ...partial,
});

const twoFirefoxes = [
  win({
    id: 10,
    app: "firefox",
    title: "YouTube — Mozilla Firefox",
    workspace: "1",
    focused: false,
    rect: { x: 0, y: 0, width: 960, height: 1200 },
  }),
  win({
    id: 11,
    app: "firefox",
    title: "GitHub — Mozilla Firefox",
    workspace: "1",
    focused: true,
    rect: { x: 960, y: 0, width: 960, height: 1200 },
  }),
];

const crossAppWindows = [
  win({
    id: 10,
    app: "firefox",
    title: "Docs — Mozilla Firefox",
    workspace: "1",
    focused: true,
  }),
  win({
    id: 20,
    app: "kitty",
    title: "zsh — ~/Projects/voxwm",
    workspace: "2",
    focused: false,
  }),
  win({
    id: 30,
    app: "com.microsoft.VSCode",
    title: "planner.ts - voxwm - Visual Studio Code",
    workspace: "3",
    focused: false,
  }),
];

const kittyFocusedWindows = crossAppWindows.map((w) => ({
  ...w,
  focused: w.id === 20,
}));

const scenarios: Scenario[] = [
  // --- Category 1: Browser reuse (NO duplicate browser window) ---
  {
    name: "reuse-browser: Open Instagram while Firefox focused",
    request: "Open Instagram.",
    windows: [win({ id: 10, app: "firefox", title: "YouTube — Mozilla Firefox", focused: true })],
    workspaces: [ws(1, true)],
    check: (s) => {
      if (s.launchedApps.length > 0) return `launched duplicate app: ${s.launchedApps.join(", ")}`;
      if (!s.openedUrls.some((u) => u.url.toLowerCase().includes("instagram")))
        return `did not open instagram URL: ${JSON.stringify(s.openedUrls)}`;
      return undefined;
    },
  },
  {
    name: "reuse-browser: Open Reddit while Firefox focused",
    request: "Open Reddit.",
    windows: [win({ id: 10, app: "firefox", title: "YouTube — Mozilla Firefox", focused: true })],
    workspaces: [ws(1, true)],
    check: (s) => {
      if (s.launchedApps.length > 0) return `launched duplicate app: ${s.launchedApps.join(", ")}`;
      if (!s.openedUrls.some((u) => u.url.toLowerCase().includes("reddit")))
        return `did not open reddit URL: ${JSON.stringify(s.openedUrls)}`;
      return undefined;
    },
  },
  {
    name: "reuse-browser: Open YouTube from kitty (focuses Firefox, no launch)",
    request: "Open YouTube.",
    windows: kittyFocusedWindows,
    workspaces: [ws(1, false), ws(2, true), ws(3, false)],
    check: (s) => {
      if (s.launchedApps.length > 0) return `launched duplicate app: ${s.launchedApps.join(", ")}`;
      if (!s.openedUrls.some((u) => u.url.toLowerCase().includes("youtube")))
        return `did not open youtube URL: ${JSON.stringify(s.openedUrls)}`;
      if (s.windows.find((w) => w.focused)?.app !== "firefox")
        return `did not focus firefox (focused=${s.windows.find((w) => w.focused)?.app})`;
      return undefined;
    },
  },
  {
    name: "reuse-browser: Search from kitty (focuses Firefox, no launch)",
    request: "Search for TypeScript generics.",
    windows: kittyFocusedWindows,
    workspaces: [ws(1, false), ws(2, true), ws(3, false)],
    check: (s) => {
      if (s.launchedApps.length > 0) return `launched duplicate app: ${s.launchedApps.join(", ")}`;
      if (!s.searched.some((q) => q.query.toLowerCase().includes("typescript")))
        return `did not web_search: ${JSON.stringify(s.searched)}`;
      if (s.windows.find((w) => w.focused)?.app !== "firefox")
        return `did not focus firefox (focused=${s.windows.find((w) => w.focused)?.app})`;
      return undefined;
    },
  },

  // --- Category 2: Inactive & spatial multi-window targeting ---
  {
    name: "inactive-close: Close the Firefox on the left (right is focused)",
    request: "Close the Firefox on the left.",
    windows: twoFirefoxes,
    workspaces: [ws(1, true)],
    check: (s) =>
      s.closedIds.includes(10) && !s.closedIds.includes(11)
        ? undefined
        : `closedIds=${JSON.stringify(s.closedIds)} (expected [10])`,
  },
  {
    name: "inactive-close: Close the Firefox on the right (left is focused)",
    request: "Close the Firefox on the right.",
    windows: twoFirefoxes.map((w) => ({ ...w, focused: w.id === 10 })),
    workspaces: [ws(1, true)],
    check: (s) =>
      s.closedIds.includes(11) && !s.closedIds.includes(10)
        ? undefined
        : `closedIds=${JSON.stringify(s.closedIds)} (expected [11])`,
  },
  {
    name: "inactive-close: Close the other Firefox (right is focused)",
    request: "Close the other Firefox.",
    windows: twoFirefoxes,
    workspaces: [ws(1, true)],
    check: (s) =>
      s.closedIds.includes(10) && !s.closedIds.includes(11)
        ? undefined
        : `closedIds=${JSON.stringify(s.closedIds)} (expected [10])`,
  },
  {
    name: "inactive-focus: Focus the Firefox on the left (right is focused)",
    request: "Focus the Firefox on the left.",
    windows: twoFirefoxes,
    workspaces: [ws(1, true)],
    check: (s) =>
      s.windows.find((w) => w.focused)?.id === 10
        ? undefined
        : `focusedId=${s.windows.find((w) => w.focused)?.id} (expected 10)`,
  },
  {
    name: "inactive-close: Close the terminal (on workspace 2 while Firefox ws 1 focused)",
    request: "Close the terminal.",
    windows: crossAppWindows,
    workspaces: [ws(1, true), ws(2, false), ws(3, false)],
    check: (s) =>
      s.closedIds.includes(20) && !s.closedIds.includes(10)
        ? undefined
        : `closedIds=${JSON.stringify(s.closedIds)} (expected [20])`,
  },
  {
    name: "inactive-close: Close the terminal on workspace 2 (two kitties)",
    request: "Close the terminal on workspace 2.",
    windows: [
      win({ id: 20, app: "kitty", title: "zsh", workspace: "1", focused: true }),
      win({ id: 21, app: "kitty", title: "zsh", workspace: "2", focused: false }),
    ],
    workspaces: [ws(1, true), ws(2, false)],
    check: (s) =>
      s.closedIds.includes(21) && !s.closedIds.includes(20)
        ? undefined
        : `closedIds=${JSON.stringify(s.closedIds)} (expected [21])`,
  },

  // --- Category 3: Cross-app focus switching ---
  {
    name: "cross-app: Run git status in the terminal (Firefox focused)",
    request: "Run git status in the terminal.",
    windows: crossAppWindows,
    workspaces: [ws(1, true), ws(2, false), ws(3, false)],
    check: (s) => {
      if (s.launchedApps.length > 0) return `launched new app: ${s.launchedApps.join(", ")}`;
      if (!s.typed.some((t) => t.app === "kitty" && t.text.includes("git status")))
        return `typed=${JSON.stringify(s.typed)} (expected git status in kitty)`;
      return undefined;
    },
  },
  {
    name: "cross-app: List files in the terminal (Firefox focused)",
    request: "In the terminal, list the files.",
    windows: crossAppWindows,
    workspaces: [ws(1, true), ws(2, false), ws(3, false)],
    check: (s) => {
      if (s.launchedApps.length > 0) return `launched new app: ${s.launchedApps.join(", ")}`;
      if (!s.typed.some((t) => t.app === "kitty" && /\bls\b/.test(t.text)))
        return `typed=${JSON.stringify(s.typed)} (expected ls in kitty)`;
      return undefined;
    },
  },
  {
    name: "cross-app: Open github.com in Firefox (kitty focused)",
    request: "Open github.com in Firefox.",
    windows: kittyFocusedWindows,
    workspaces: [ws(1, false), ws(2, true), ws(3, false)],
    check: (s) => {
      if (s.launchedApps.length > 0) return `launched duplicate app: ${s.launchedApps.join(", ")}`;
      if (!s.openedUrls.some((u) => u.url.toLowerCase().includes("github.com")))
        return `openedUrls=${JSON.stringify(s.openedUrls)}`;
      if (s.windows.find((w) => w.focused)?.app !== "firefox")
        return `did not focus firefox (focused=${s.windows.find((w) => w.focused)?.app})`;
      return undefined;
    },
  },
  {
    name: "cross-app: Play jazz on YouTube from kitty (focuses Firefox, no launch)",
    request: "Play some jazz on YouTube.",
    windows: kittyFocusedWindows,
    workspaces: [ws(1, false), ws(2, true), ws(3, false)],
    check: (s) => {
      if (s.launchedApps.length > 0) return `launched duplicate app: ${s.launchedApps.join(", ")}`;
      if (!s.openedUrls.some((u) => u.url.includes("youtube.com/results")))
        return `openedUrls=${JSON.stringify(s.openedUrls)}`;
      if (s.windows.find((w) => w.focused)?.app !== "firefox")
        return `did not focus firefox (focused=${s.windows.find((w) => w.focused)?.app})`;
      return undefined;
    },
  },
  {
    name: "cross-app: Switch to VS Code and open rounds.ts (Firefox focused)",
    request: "Switch to VS Code and open rounds.ts.",
    windows: crossAppWindows,
    workspaces: [ws(1, true), ws(2, false), ws(3, false)],
    check: (s) => {
      if (s.launchedApps.length > 0) return `launched duplicate app: ${s.launchedApps.join(", ")}`;
      if (s.windows.find((w) => w.focused)?.app !== "com.microsoft.VSCode")
        return `did not focus VS Code (focused=${s.windows.find((w) => w.focused)?.app})`;
      if (!s.openedFiles.some((f) => f.file.includes("rounds.ts")))
        return `openedFiles=${JSON.stringify(s.openedFiles)}`;
      return undefined;
    },
  },
  {
    name: "site-open: Open Instagram while Firefox is focused on New Tab",
    request: "Open Instagram.",
    windows: [win({ id: 10, app: "firefox", title: "Mozilla Firefox", focused: true })],
    workspaces: [ws(1, true)],
    check: (s) => {
      if (s.launchedApps.length > 0) return `launched duplicate app: ${s.launchedApps.join(", ")}`;
      if (!s.openedUrls.some((u) => u.url.includes("instagram.com") && u.newTab))
        return `expected open_url instagram newTab, got ${JSON.stringify(s.openedUrls)}`;
      return undefined;
    },
  },
  {
    name: "site-open: Open Instagram in a new tab (never switch_tab)",
    request: "Open Instagram in a new tab.",
    windows: [win({ id: 10, app: "firefox", title: "New Tab — Mozilla Firefox", focused: true })],
    workspaces: [ws(1, true)],
    check: (s, steps) => {
      if (steps.some((st) => st.action === "switch_tab"))
        return `misrouted to switch_tab: ${JSON.stringify(steps)}`;
      if (!s.openedUrls.some((u) => u.url.includes("instagram.com") && u.newTab))
        return `expected open_url instagram newTab, got ${JSON.stringify(s.openedUrls)}`;
      return undefined;
    },
  },
  {
    name: "site-open (planner): Open an unlisted website (Letterboxd) on Firefox New Tab",
    request: "Open Letterboxd.",
    windows: [win({ id: 10, app: "firefox", title: "Mozilla Firefox", focused: true })],
    workspaces: [ws(1, true)],
    check: (s, steps) => {
      if (s.launchedApps.length > 0) return `launched duplicate app: ${s.launchedApps.join(", ")}`;
      if (!s.openedUrls.some((u) => u.url.includes("letterboxd.com")))
        return `expected open_url letterboxd.com, got steps=${JSON.stringify(steps)} urls=${JSON.stringify(s.openedUrls)}`;
      return undefined;
    },
  },
];

let passed = 0;
console.log(`Benchmarking ${scenarios.length} complex window/focus scenarios on ${model}\n`);

for (const sc of scenarios) {
  const { state, desktop, browser, editors, apps } = makeWorld(sc.windows, sc.workspaces);
  const view = new DesktopView([]);
  const planner = new OllamaPlanner(ollama, {
    model,
    think: false,
    contextLength: 8192,
    timeoutMs: 30_000,
    windowManager: "sway",
    system: "System: Arch Linux, sway, firefox, kitty",
    view,
  });
  const router = new IntentRouter([new RuleResolver(BUILTIN_RULES), planner]);
  const executor = new Executor({
    desktop,
    apps,
    locator: { locate: async () => undefined },
    browser,
    sessions: NO_SESSIONS,
    editors,
    handlers: actionHandlers,
    policy: { confirm: "never", terminals: ["kitty"] },
    confirm: async () => true,
    notify: () => {},
    launchWaitMs: 50,
  });

  const signal = new AbortController().signal;
  const t0 = performance.now();
  const intent = await router.resolve(toUtterance(sc.request), {
    snapshot: lazySnapshot(desktop.wm, signal),
    apps,
    browser,
    sessions: NO_SESSIONS,
    editors,
    signal,
  });
  const ms = Math.round(performance.now() - t0);

  if (intent.kind !== "plan") {
    console.log(`✗ [${ms}ms] ${sc.name}: got ${intent.kind}`);
    continue;
  }

  let execErr: string | undefined;
  let allSteps: Step[] = [...intent.plan.steps];
  let rounds = 1;
  try {
    const result = await runRounds(
      intent.plan,
      toUtterance(sc.request),
      {
        desktop,
        apps,
        browser,
        sessions: NO_SESSIONS,
        editors,
        router,
        executor,
        view,
        waitForPage: async () => {},
      },
      signal,
      { limits: { maxRounds: 4, timeBudgetMs: 25_000, historyRounds: 4 } },
    );
    allSteps = result.plans.flatMap((p) => p.steps);
    rounds = result.rounds.length;
  } catch (e) {
    execErr = e instanceof Error ? e.message : String(e);
  }
  const err = execErr ?? sc.check(state, allSteps, intent.plan.origin);
  if (!err) passed++;
  console.log(
    `${err ? "✗" : "✓"} [${Math.round(performance.now() - t0)}ms, ${intent.plan.origin}, ${rounds}r] ${sc.name}\n   steps=${JSON.stringify(allSteps)}${err ? `\n   ERROR: ${err}` : ""}`,
  );
}

console.log(`\nSummary (${model}): ${passed}/${scenarios.length} passed`);
if (passed < scenarios.length) process.exitCode = 1;
