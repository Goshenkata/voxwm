/**
 * Benchmarks vague prompts, current-focus perception, and short-term cross-command memory
 * (including multi-turn follow-ups with screenshots and STT mishearing recovery).
 *
 * Usage:
 *   node scripts/bench-memory.ts [model]
 */
import { deflateSync } from "node:zlib";
import type { Step } from "../src/actions/schema.ts";
import type { AppCatalog, AppEntry } from "../src/apps/catalog.ts";
import { type BrowserServices, NO_MEDIA, NO_PAGE } from "../src/browser/types.ts";
import { RecentCommandMemory } from "../src/daemon/memory.ts";
import type { WindowInfo, WorkspaceInfo } from "../src/desktop/types.ts";
import { DesktopView } from "../src/integrations/view.ts";
import { toUtterance } from "../src/intent/normalize.ts";
import { OllamaPlanner } from "../src/intent/planner.ts";
import { IntentRouter } from "../src/intent/router.ts";
import { BUILTIN_RULES, RuleResolver } from "../src/intent/rules.ts";
import { OllamaClient } from "../src/llm/ollama.ts";
import { NO_SESSIONS } from "../src/sessions/registry.ts";

const model = process.argv[2] ?? "gemma4:e4b";
const ollamaUrl = process.env.OLLAMA_URL ?? "http://127.0.0.1:11434";

// ---------- Minimal 1280x800 PNG UI renderer ----------
const W = 1280;
const H = 800;
const FONT: Record<string, readonly string[]> = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
  D: ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01111", "10000", "10000", "10111", "10001", "10001", "01111"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["11111", "00100", "00100", "00100", "00100", "00100", "11111"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
};

class Canvas {
  readonly buf = Buffer.alloc(W * H * 3, 22);
  rect(x0: number, y0: number, w: number, h: number, r: number, g: number, b: number) {
    for (let y = Math.max(0, y0); y < Math.min(H, y0 + h); y++) {
      for (let x = Math.max(0, x0); x < Math.min(W, x0 + w); x++) {
        const i = (y * W + x) * 3;
        this.buf[i] = r;
        this.buf[i + 1] = g;
        this.buf[i + 2] = b;
      }
    }
  }
  text(str: string, x0: number, y0: number, scale: number, r: number, g: number, b: number) {
    let cx = x0;
    for (const ch of str.toUpperCase()) {
      const glyph = FONT[ch] ?? FONT[" "];
      for (let gy = 0; gy < 7; gy++) {
        const row = glyph?.[gy] ?? "00000";
        for (let gx = 0; gx < 5; gx++) {
          if (row[gx] === "1") this.rect(cx + gx * scale, y0 + gy * scale, scale, scale, r, g, b);
        }
      }
      cx += 6 * scale;
    }
  }
  toBase64Png(): string {
    const crc32 = (data: Buffer) => {
      let c = 0xffffffff;
      for (let i = 0; i < data.length; i++) {
        c ^= data[i] ?? 0;
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
      }
      return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (type: string, data: Buffer) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const t = Buffer.from(type, "ascii");
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
      return Buffer.concat([len, t, data, crc]);
    };
    const raw = Buffer.alloc(H * (1 + W * 3));
    for (let y = 0; y < H; y++) {
      raw[y * (1 + W * 3)] = 0;
      this.buf.copy(raw, y * (1 + W * 3) + 1, y * W * 3, (y + 1) * W * 3);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(W, 0);
    ihdr.writeUInt32BE(H, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    return Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]).toString("base64");
  }
}

function instagramScreen(): string {
  const c = new Canvas();
  c.rect(0, 0, 240, H, 30, 30, 36);
  c.text("INSTAGRAM", 20, 24, 3, 255, 255, 255);
  const nav = ["HOME", "SEARCH", "EXPLORE", "REELS", "MESSAGES", "PROFILE"];
  nav.forEach((label, i) => {
    const y = 100 + i * 72;
    c.rect(18, y, 200, 52, label === "MESSAGES" ? 65 : 42, 46, 58);
    c.text(label, 34, y + 18, 2, 245, 245, 250);
  });
  c.text("DIRECT MESSAGES", 320, 48, 3, 230, 230, 240);
  return c.toBase64Png();
}

function youtubeGridScreen(): string {
  const c = new Canvas();
  c.rect(0, 0, W, 56, 32, 32, 38);
  c.text("YOUTUBE", 24, 16, 3, 255, 60, 60);
  const cards = [
    { x: 120, y: 100, color: [185, 65, 145], title: "NIGHTCORE MIX" },
    { x: 500, y: 100, color: [60, 135, 195], title: "EDM DANCE MUSIC" },
    { x: 880, y: 100, color: [85, 155, 85], title: "RUST GUIDE" },
  ] as const;
  for (const card of cards) {
    c.rect(card.x, card.y, 340, 200, card.color[0], card.color[1], card.color[2]);
    c.rect(card.x, card.y + 200, 340, 56, 36, 36, 44);
    c.text(card.title, card.x + 12, card.y + 218, 3, 240, 240, 240);
  }
  return c.toBase64Png();
}

function vscodePopupScreen(): string {
  const c = new Canvas();
  c.rect(0, 0, 240, H, 32, 34, 42);
  c.text("PLANNER.TS", 20, 40, 2, 230, 230, 240);
  c.rect(740, 580, 510, 190, 52, 56, 70);
  c.text("EXTENSION UPDATE READY", 764, 606, 2, 255, 255, 255);
  c.rect(1020, 700, 160, 46, 95, 100, 118);
  c.text("DISMISS", 1044, 716, 2, 255, 255, 255);
  return c.toBase64Png();
}

const APPS: readonly AppEntry[] = [
  {
    id: "firefox.desktop",
    name: "Firefox",
    keywords: ["browser"],
    launch: { kind: "command", argv: ["firefox"] },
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
    keywords: ["vscode", "code"],
    launch: { kind: "command", argv: ["code"] },
  },
];

const apps: AppCatalog = {
  find: (q) =>
    APPS.find(
      (a) =>
        a.name.toLowerCase() === q.trim().toLowerCase() ||
        a.keywords.includes(q.trim().toLowerCase()),
    ),
  names: () => APPS.map((a) => a.name),
  windowNames: (q) => {
    const k = q.trim().toLowerCase();
    if (k === "terminal" || k === "kitty") return ["kitty"];
    if (k === "browser" || k === "firefox") return ["firefox"];
    if (k === "code" || k === "vscode") return ["com.microsoft.VSCode"];
    return [];
  },
  launch: () => {},
};

const browser: BrowserServices = {
  tabs: {
    connected: async () => ["firefox"],
    tabs: async () => [],
    activate: async () => {},
    activateNumber: async () => {},
    close: async () => {},
    open: async () => {},
    search: async () => {},
    history: async () => 1,
  },
  matcher: { find: async () => undefined },
  strictMatcher: { find: async () => undefined },
  page: NO_PAGE,
  media: NO_MEDIA,
};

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

const igScreen = instagramScreen();
const ytScreen = youtubeGridScreen();
const vsScreen = vscodePopupScreen();

interface MemoryCase {
  readonly name: string;
  readonly request: string;
  readonly windows: readonly WindowInfo[];
  readonly workspaces: readonly WorkspaceInfo[];
  readonly recent: readonly {
    request: string;
    actions: readonly string[];
    outcome: "done" | "failed";
    reason?: string;
    focused?: string;
  }[];
  readonly screen?: string;
  readonly ok: (steps: readonly Step[]) => boolean;
}

const igWindows = [
  win({
    id: 1,
    app: "firefox",
    title: "Instagram — Mozilla Firefox",
    workspace: "1",
    focused: true,
  }),
  win({ id: 2, app: "kitty", title: "zsh", workspace: "2", focused: false }),
  win({
    id: 3,
    app: "antigravity-app",
    title: "Voice Model Benchmark",
    workspace: "3",
    focused: false,
  }),
];

const ytWindows = [
  win({ id: 1, app: "firefox", title: "YouTube — Mozilla Firefox", workspace: "1", focused: true }),
  win({ id: 2, app: "kitty", title: "zsh", workspace: "2", focused: false }),
];

const vsWindows = [
  win({
    id: 1,
    app: "com.microsoft.VSCode",
    title: "planner.ts - voxwm - Visual Studio Code",
    workspace: "2",
    focused: true,
  }),
  win({ id: 2, app: "firefox", title: "GitHub — Mozilla Firefox", workspace: "1", focused: false }),
];

const kittyWindows = [
  win({ id: 1, app: "kitty", title: "zsh — ~/Projects/voxwm", workspace: "2", focused: true }),
  win({ id: 2, app: "firefox", title: "GitHub — Mozilla Firefox", workspace: "1", focused: false }),
];

const cases: MemoryCase[] = [
  {
    name: "undo wrong click: No, don't click that, go back.",
    request: "No, don't click that, go back.",
    windows: igWindows,
    workspaces: [ws(1, true), ws(2), ws(3)],
    recent: [
      {
        request: "Click the second icon on the left.",
        actions: ['click "the second icon on the left"'],
        outcome: "done",
        focused: 'firefox "Instagram — Mozilla Firefox" on Workspace 1',
      },
    ],
    screen: igScreen,
    ok: (steps) =>
      steps.some(
        (s) =>
          (s.action === "history" && s.direction === "back") ||
          (s.action === "key" && s.combos.some((c) => /alt\+Left|Escape/i.test(c))),
      ),
  },
  {
    name: "relative follow-up click: No, click the icon above it.",
    request: "No, click the icon above it.",
    windows: igWindows,
    workspaces: [ws(1, true), ws(2), ws(3)],
    recent: [
      {
        request: "Click Messages.",
        actions: ['click "MESSAGES"'],
        outcome: "done",
        focused: 'firefox "Instagram — Mozilla Firefox" on Workspace 1',
      },
    ],
    screen: igScreen,
    ok: (steps) =>
      steps.some(
        (s) =>
          s.action === "click" &&
          Boolean(s.target && (/reel/i.test(s.target) || /above\s+messages/i.test(s.target))),
      ),
  },
  {
    name: "misheard follow-up recovery: No, clickrios.",
    request: "No, clickrios.",
    windows: igWindows,
    workspaces: [ws(1, true), ws(2), ws(3)],
    recent: [
      {
        request: "Open Instagram.",
        actions: ["open https://www.instagram.com"],
        outcome: "done",
        focused: 'firefox "New Tab" on Workspace 1',
      },
      {
        request: "Click the reel icon.",
        actions: ['click "reel icon"'],
        outcome: "failed",
        reason: "view showed Messages instead of Reels",
        focused: 'firefox "Instagram — Mozilla Firefox" on Workspace 1',
      },
    ],
    screen: igScreen,
    ok: (steps) =>
      steps.some(
        (s) =>
          s.action === "click" &&
          Boolean(s.target && (/reel/i.test(s.target) || /above\s+messages/i.test(s.target))),
      ),
  },
  {
    name: "vague tab close: Never mind, close that tab.",
    request: "Never mind, close that tab.",
    windows: [
      win({
        id: 1,
        app: "firefox",
        title: "Reddit — Mozilla Firefox",
        workspace: "1",
        focused: true,
      }),
    ],
    workspaces: [ws(1, true)],
    recent: [
      {
        request: "Open Reddit.",
        actions: ["open https://www.reddit.com"],
        outcome: "done",
        focused: 'firefox "YouTube — Mozilla Firefox" on Workspace 1',
      },
    ],
    ok: (steps) =>
      steps.some(
        (s) =>
          (s.action === "key" && s.combos.some((c) => c.toLowerCase() === "ctrl+w")) ||
          (s.action === "close_tab" && s.scope !== "other" && s.scope !== "all"),
      ),
  },
  {
    name: "vague pronoun window op: Make it fullscreen.",
    request: "Make it fullscreen.",
    windows: ytWindows,
    workspaces: [ws(1, true), ws(2)],
    recent: [
      {
        request: "Open Firefox.",
        actions: ["open Firefox"],
        outcome: "done",
        focused: 'firefox "YouTube — Mozilla Firefox" on Workspace 1',
      },
    ],
    ok: (steps) => steps.some((s) => s.action === "window" && s.op === "fullscreen"),
  },
  {
    name: "relative grid follow-up: No, play the one next to it.",
    request: "No, play the one next to it.",
    windows: ytWindows,
    workspaces: [ws(1, true), ws(2)],
    recent: [
      {
        request: "Play the upper left.",
        actions: ['click "NIGHTCORE MIX"'],
        outcome: "done",
        focused: 'firefox "YouTube — Mozilla Firefox" on Workspace 1',
      },
    ],
    screen: ytScreen,
    ok: (steps) =>
      steps.some((s) => s.action === "click" && Boolean(s.target && /edm|dance/i.test(s.target))),
  },
  {
    name: "terminal repeat from memory: Run it again.",
    request: "Run it again.",
    windows: kittyWindows,
    workspaces: [ws(1), ws(2, true)],
    recent: [
      {
        request: "Run git status in the terminal.",
        actions: ["focus kitty", 'type "git status" + Enter'],
        outcome: "done",
        focused: 'kitty "zsh — ~/Projects/voxwm" on Workspace 2',
      },
    ],
    ok: (steps) =>
      steps.some(
        (s) =>
          (s.action === "type" && /git status/i.test(s.text) && s.submit === true) ||
          (s.action === "key" &&
            s.combos.some((c) => c === "Up") &&
            s.combos.some((c) => c === "Return")),
      ),
  },
  {
    name: "focus perception: Refresh this.",
    request: "Refresh this.",
    windows: [
      win({
        id: 1,
        app: "firefox",
        title: "GitHub — Mozilla Firefox",
        workspace: "1",
        focused: true,
      }),
      win({ id: 2, app: "kitty", title: "zsh", workspace: "2", focused: false }),
      win({
        id: 3,
        app: "com.microsoft.VSCode",
        title: "planner.ts",
        workspace: "3",
        focused: false,
      }),
    ],
    workspaces: [ws(1, true), ws(2), ws(3)],
    recent: [],
    ok: (steps) =>
      steps.some((s) => s.action === "key" && s.combos.some((c) => /^(?:F5|ctrl\+r)$/i.test(c))),
  },
  {
    name: "vague pop-up dismissal: Get rid of that pop-up.",
    request: "Get rid of that pop-up.",
    windows: vsWindows,
    workspaces: [ws(1), ws(2, true)],
    recent: [],
    screen: vsScreen,
    ok: (steps) =>
      steps.some(
        (s) =>
          (s.action === "click" && Boolean(s.target && /dismiss|close|x/i.test(s.target))) ||
          (s.action === "key" && s.combos.some((c) => c === "Escape")),
      ),
  },
  {
    name: "workspace memory: Take me back to where I was.",
    request: "Take me back to where I was.",
    windows: igWindows,
    workspaces: [ws(1, true), ws(2), ws(3)],
    recent: [
      {
        request: "Go to workspace one.",
        actions: ["workspace 1"],
        outcome: "done",
        focused: 'antigravity-app "Voice Model Benchmark" on Workspace 3',
      },
    ],
    ok: (steps) =>
      steps.some(
        (s) =>
          (s.action === "workspace_step" && (s.to === "back" || s.to === "previous")) ||
          (s.action === "focus_workspace" && String(s.workspace) === "3") ||
          (s.action === "focus_window" && /antigravity|voice model/i.test(s.query)),
      ),
  },
  {
    name: "search refinement: Actually search for rust tokio instead.",
    request: "Actually search for rust tokio instead.",
    windows: ytWindows,
    workspaces: [ws(1, true), ws(2)],
    recent: [
      {
        request: "Search for TypeScript generics.",
        actions: ['search "TypeScript generics"'],
        outcome: "done",
        focused: 'firefox "Google" on Workspace 1',
      },
    ],
    ok: (steps) => steps.some((s) => s.action === "web_search" && /rust tokio/i.test(s.query)),
  },
  {
    name: "pronoun move after launch: Put it on workspace 2.",
    request: "Put it on workspace 2.",
    windows: ytWindows,
    workspaces: [ws(1, true), ws(2)],
    recent: [
      {
        request: "Open Firefox.",
        actions: ["open Firefox"],
        outcome: "done",
        focused: 'firefox "YouTube — Mozilla Firefox" on Workspace 1',
      },
    ],
    ok: (steps) =>
      steps.some((s) => s.action === "move_to_workspace" && String(s.workspace) === "2"),
  },
];

const ollama = new OllamaClient(ollamaUrl, "30m");
let passed = 0;

console.log(
  `Benchmarking ${cases.length} vague-prompt, perception, and memory cases on ${model}\n`,
);

for (const c of cases) {
  const mem = new RecentCommandMemory({ maxTurns: 5, ttlMs: 180_000 });
  for (const r of c.recent) mem.record(r);
  const recentHistory = mem.recent();

  const planner = new OllamaPlanner(ollama, {
    model,
    think: false,
    contextLength: 8192,
    timeoutMs: 30_000,
    windowManager: "sway",
    system: "System: Arch Linux, sway, firefox, kitty",
    view: new DesktopView([]),
    ...(c.screen ? { captureScreen: async () => c.screen } : {}),
  });
  const router = new IntentRouter([new RuleResolver(BUILTIN_RULES), planner]);

  const focused = c.windows.find((w) => w.focused);
  const t0 = performance.now();
  const intent = await router.resolve(toUtterance(c.request), {
    snapshot: async () => ({ focused, windows: c.windows, workspaces: c.workspaces }),
    apps,
    browser,
    sessions: NO_SESSIONS,
    ...(recentHistory.length ? { recentHistory } : {}),
    signal: new AbortController().signal,
  });
  const ms = Math.round(performance.now() - t0);
  const steps = intent.kind === "plan" ? intent.plan.steps : [];
  const origin = intent.kind === "plan" ? intent.plan.origin : intent.kind;
  const pass = intent.kind === "plan" && c.ok(steps);
  if (pass) passed++;
  console.log(
    `${pass ? "✓" : "✗"} [${ms}ms, ${origin}] ${c.name}\n   steps=${JSON.stringify(steps)}`,
  );
}

console.log(`\nSummary (${model}): ${passed}/${cases.length} passed`);
if (passed < cases.length) process.exitCode = 1;
