/**
 * Compares planner models on requests the fixed phrases don't cover, against a fixed desktop so
 * every model sees the same input. Usage:
 *   node scripts/bench-planner.ts <model>[:think=false][:ctx=8192] ...
 * Prints one JSON line per model, plus a per-request table.
 */
import { execFileSync } from "node:child_process";
import type { Step } from "../src/actions/schema.ts";
import type { AppCatalog } from "../src/apps/catalog.ts";
import { NO_TABS } from "../src/browser/bridge.ts";
import { FuzzyTabMatcher } from "../src/browser/match.ts";
import { NO_MEDIA, NO_PAGE } from "../src/browser/types.ts";
import { DesktopView } from "../src/integrations/view.ts";
import { toUtterance } from "../src/intent/normalize.ts";
import { OllamaPlanner } from "../src/intent/planner.ts";
import type { DesktopSnapshot, Intent } from "../src/intent/types.ts";
import { OllamaClient } from "../src/llm/ollama.ts";
import { NO_SESSIONS } from "../src/sessions/registry.ts";

const rect = { x: 0, y: 0, width: 1920, height: 1200 };
const snapshot: DesktopSnapshot = {
  focused: {
    id: 1,
    app: "firefox",
    title: "GitHub - Mozilla Firefox",
    workspace: "1",
    focused: true,
    rect,
  },
  windows: [
    {
      id: 1,
      app: "firefox",
      title: "GitHub - Mozilla Firefox",
      workspace: "1",
      focused: true,
      rect,
    },
    { id: 2, app: "kitty", title: "~/Projects", workspace: "2", focused: false, rect },
    { id: 3, app: "code", title: "main.ts - voxwm", workspace: "3", focused: false, rect },
  ],
  workspaces: [1, 2, 3].map((n) => ({
    num: n,
    name: String(n),
    focused: n === 1,
    visible: n === 1,
    output: "DP-4",
  })),
};
const appNames = ["Firefox", "Chromium", "kitty", "Alacritty", "Visual Studio Code", "GIMP", "mpv"];
const apps: AppCatalog = {
  find: (q) => {
    const name = appNames.find((n) => n.toLowerCase() === q.toLowerCase());
    return name
      ? { id: name, name, keywords: [], launch: { kind: "command", argv: [name] } }
      : undefined;
  },
  names: () => appNames,
  launch: () => {},
  windowNames: () => [],
};

type Check = (steps: readonly Step[]) => boolean;
const keys = (s: readonly Step[]) =>
  s.flatMap((x) => (x.action === "key" ? x.combos.map((c) => c.toLowerCase()) : []));
const onlyKeys =
  (...accepted: string[]): Check =>
  (s) =>
    s.length > 0 && s.every((x) => x.action === "key") && keys(s).some((k) => accepted.includes(k));
const typed = (s: readonly Step[]) => s.find((x) => x.action === "type");

const CASES: [string, Check][] = [
  [
    "go back a page",
    (s) =>
      onlyKeys("alt+left")(s) ||
      (s.length === 1 && s[0]?.action === "history" && s[0].direction === "back"),
  ],
  ["close this tab", onlyKeys("ctrl+w")],
  ["reload the page", onlyKeys("f5", "ctrl+r")],
  ["zoom in", onlyKeys("ctrl+plus", "ctrl+equal", "ctrl+shift+plus", "ctrl+shift+equal")],
  ["copy this", onlyKeys("ctrl+c")],
  ["undo that", onlyKeys("ctrl+z")],
  ["save the file", (s) => keys(s).includes("ctrl+s")],
  [
    "scroll to the top",
    (s) =>
      keys(s).some((k) => ["home", "ctrl+home"].includes(k)) ||
      s.some((x) => x.action === "scroll" && x.direction === "up"),
  ],
  [
    "put this window on workspace 5",
    (s) => s.length === 1 && s[0]?.action === "move_to_workspace" && String(s[0].workspace) === "5",
  ],
  [
    "switch to the terminal", // the terminal is the only window on workspace 2
    // One step is best; focusing its workspace and then the window also gets there.
    (s) =>
      s.length <= 2 &&
      s.every(
        (x) =>
          (x.action === "focus_window" && /kitty|terminal/i.test(x.query)) ||
          (x.action === "focus_workspace" && String(x.workspace) === "2"),
      ),
  ],
  [
    "make this window float",
    (s) => s.length === 1 && s[0]?.action === "window" && s[0].op === "floating",
  ],
  [
    "open a new terminal",
    // "terminal" is the configured terminal's alias.
    (s) =>
      s.length === 1 && s[0]?.action === "launch" && /kitty|alacritty|terminal/i.test(s[0].app),
  ],
  [
    "open a new tab and go to github.com",
    (s) =>
      (s.length === 1 &&
        s[0]?.action === "open_url" &&
        s[0].new_tab === true &&
        /github\.com/.test(s[0].url)) ||
      (keys(s).includes("ctrl+t") &&
        typed(s)?.action === "type" &&
        /github\.com/.test((typed(s) as { text: string }).text)),
  ],
  [
    "open chromium and search for cats",
    // web_search acts on the focused browser, which the launch just opened.
    (s) =>
      s[0]?.action === "launch" &&
      /chromium/i.test(s[0].app) &&
      s.some(
        (x) =>
          (x.action === "web_search" && /cats/.test(x.query)) ||
          (x.action === "type" && /cats/.test(x.text)),
      ),
  ],
  [
    "move the code editor to workspace 2",
    (s) =>
      s.some(
        (x) =>
          x.action === "move_to_workspace" &&
          String(x.workspace) === "2" &&
          /code/i.test(x.window ?? ""),
      ) ||
      (s.some((x) => x.action === "focus_window" && /code/i.test(x.query)) &&
        s.some((x) => x.action === "move_to_workspace" && String(x.workspace) === "2")),
  ],
  [
    "click the sign in button",
    (s) => s.length === 1 && s[0]?.action === "click" && /sign in/i.test(s[0].target ?? ""),
  ],
  ["what's the weather like", (s) => s.length === 0],
  ["tell me a joke", (s) => s.length === 0],
];

interface ModelSpec {
  model: string;
  think?: boolean;
  ctx?: number;
}

function parseSpec(arg: string): ModelSpec {
  const [model = "", ...opts] = arg.split("@");
  const spec: ModelSpec = { model };
  for (const opt of opts) {
    const [k, v] = opt.split("=");
    if (k === "think") spec.think = v === "true";
    if (k === "ctx") spec.ctx = Number(v);
  }
  return spec;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] ?? 0;
};

const ollama = new OllamaClient(process.env.OLLAMA_URL ?? "http://127.0.0.1:11434", "10m");

for (const spec of process.argv.slice(2).map(parseSpec)) {
  const planner = new OllamaPlanner(ollama, {
    model: spec.model,
    think: spec.think,
    contextLength: spec.ctx ?? 8192,
    timeoutMs: 180_000,
    windowManager: "i3",
    view: new DesktopView([]),
  });
  const run = async (text: string): Promise<{ intent?: Intent; error?: string; ms: number }> => {
    const started = performance.now();
    try {
      const intent = await planner.resolve(toUtterance(text), {
        snapshot: async () => snapshot,
        apps,
        browser: {
          tabs: NO_TABS,
          matcher: new FuzzyTabMatcher(0.4),
          strictMatcher: new FuzzyTabMatcher(0.4),
          page: NO_PAGE,
          media: NO_MEDIA,
        },
        sessions: NO_SESSIONS,
        signal: AbortSignal.timeout(180_000),
      });
      return { intent, ms: performance.now() - started };
    } catch (error) {
      return { error: (error as Error).message.split("\n")[0], ms: performance.now() - started };
    }
  };
  const load = await run("focus left"); // warm-up: loads the model
  const processor = execFileSync("ollama", ["ps"])
    .toString()
    .split("\n")
    .find((l) => l.startsWith(spec.model.split("@")[0] ?? ""))
    ?.match(/(\d+%(?:\/\d+%)? (?:CPU\/GPU|GPU|CPU))/)?.[1];
  const results = [];
  for (const [text, check] of CASES) {
    const r = await run(text);
    const steps =
      r.intent?.kind === "plan"
        ? r.intent.plan.steps
        : r.intent?.kind === "ignore"
          ? []
          : undefined;
    const ok = steps !== undefined && check(steps);
    results.push({ text, ok, ms: Math.round(r.ms), steps, error: r.error });
    console.error(
      `${ok ? "✓" : "✗"} ${spec.model} ${Math.round(r.ms)}ms ${text} -> ${r.error ?? JSON.stringify(steps)}`,
    );
  }
  const times = results.map((r) => r.ms);
  console.log(
    JSON.stringify({
      model: spec.model,
      think: spec.think,
      correct: results.filter((r) => r.ok).length,
      total: CASES.length,
      invalid: results.filter((r) => r.error).length,
      medianMs: median(times),
      maxMs: Math.max(...times),
      loadMs: Math.round(load.ms),
      processor,
      failed: results.filter((r) => !r.ok).map((r) => r.text),
    }),
  );
  try {
    execFileSync("ollama", ["stop", spec.model]);
  } catch {}
}
