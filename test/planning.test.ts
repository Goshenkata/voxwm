import { describe, expect, it } from "vitest";
import { Executor } from "../src/actions/executor.ts";
import { actionHandlers } from "../src/actions/handlers.ts";
import { type Plan, type Step, StepSchema } from "../src/actions/schema.ts";
import { describeSystem, gatherSystemFacts, parseOsRelease } from "../src/apps/system.ts";
import { runRounds } from "../src/daemon/rounds.ts";
import { windowsFromTree } from "../src/desktop/i3-compatible.ts";
import type { WindowInfo } from "../src/desktop/types.ts";
import { describeWindows } from "../src/intent/describe.ts";
import { MAX_ROUNDS, systemPrompt } from "../src/intent/planner.ts";
import { IntentRouter } from "../src/intent/router.ts";
import { isCompound } from "../src/intent/rules.ts";
import type { Resolver } from "../src/intent/types.ts";
import { findWindow } from "../src/intent/windows.ts";
import { fakeApps, fakeBrowser, fakeDesktop, rect, WORKSPACES, windowInfo } from "./helpers.ts";

describe("compound requests", () => {
  it.each([
    "go to workspace 1 open up a terminal type pacman update then close the terminal",
    "open firefox and play some music on youtube",
    "make it fullscreen and then go to workspace 2",
    "open a terminal after that run htop",
  ])("%j goes to the planner", (text) => expect(isCompound(text)).toBe(true));

  it.each([
    "type ls and press enter",
    "press ctrl l then ctrl c",
    "move this to workspace 2 and follow",
    "go to workspace 3",
    "search for rock and roll",
  ])("%j is one command", (text) => expect(isCompound(text)).toBe(false));

  it("doesn't take a window name buried in a sentence as the window", () => {
    const windows = [windowInfo({ id: 1, app: "firefox", title: "YouTube" })];
    expect(findWindow("firefox window", windows)?.id).toBe(1);
    expect(findWindow("workspace 1 then make my firefox full screen", windows)).toBeUndefined();
  });
});

describe("desktop context", () => {
  it("records container layouts and floating windows", () => {
    const leaf = (id: number, app_id: string) => ({ id, type: "con", app_id, rect, name: app_id });
    const tree = {
      id: 1,
      type: "root",
      rect,
      nodes: [
        {
          id: 2,
          type: "output",
          layout: "output",
          rect,
          nodes: [
            {
              id: 3,
              type: "workspace",
              name: "1",
              layout: "splith",
              rect,
              nodes: [
                leaf(4, "firefox"),
                { id: 5, type: "con", layout: "tabbed", rect, nodes: [leaf(6, "kitty")] },
              ],
              floating_nodes: [leaf(7, "pavucontrol")],
            },
          ],
        },
      ],
    };
    const windows = windowsFromTree(tree);
    expect(windows.map((w) => [w.app, w.container, w.floating ?? false])).toEqual([
      ["firefox", "splith", false],
      ["kitty", "tabbed", false],
      ["pavucontrol", "splith", true],
    ]);
  });

  it("tells the planner about tabbed groups and floating windows", () => {
    const windows: WindowInfo[] = [
      windowInfo({ id: 1, app: "firefox", container: "tabbed", focused: true }),
      windowInfo({ id: 2, app: "pavucontrol", floating: true }),
    ];
    const text = describeWindows({ windows, workspaces: WORKSPACES, focused: windows[0] });
    expect(text).toContain("firefox (full, in a tabbed group, focused)");
    expect(text).toContain("pavucontrol (floating)");
  });

  it("describes the system from os-release, tools and roles", async () => {
    expect(parseOsRelease('NAME="Arch Linux"\nPRETTY_NAME="Arch Linux"\n')).toBe("Arch Linux");
    const facts = await gatherSystemFacts({
      windowManager: "sway",
      apps: { terminal: ["kitty", "-1"], browser: "firefox.desktop" },
      env: { SHELL: "/bin/bash" },
      exists: async (c) => ["pacman", "paru", "nvim"].includes(c),
      osRelease: async () => 'PRETTY_NAME="Arch Linux"',
    });
    const text = describeSystem(facts);
    expect(text).toContain("System: Arch Linux; window manager sway; shell bash; terminal kitty");
    expect(text).toContain("browser firefox");
    expect(text).toContain("text editor nvim");
    expect(text).toContain("sudo pacman -Syu");
    expect(text).toContain("paru");
    expect(text).not.toContain("apt");
  });
});

describe("launch", () => {
  function launchSetup() {
    const windows = [windowInfo({ id: 1, app: "firefox", focused: true })];
    const { desktop, calls } = fakeDesktop(windows);
    const { apps } = fakeApps();
    // The launched app's window appears on the next look.
    const launch = apps.launch;
    apps.launch = (app) => {
      launch(app);
      windows.push(windowInfo({ id: 2, app: "kitty" }));
    };
    const executor = new Executor({
      desktop,
      apps,
      locator: { locate: async () => undefined },
      browser: fakeBrowser().browser,
      handlers: actionHandlers,
      policy: { confirm: "never", terminals: [] },
      confirm: async () => true,
      notify: () => {},
      launchWaitMs: 1_000,
    });
    const run = (...steps: Step[]) =>
      executor.execute({ steps, origin: "planner", request: "t" }, new AbortController().signal);
    return { run, calls };
  }

  it("splits, waits for the new window, focuses it, then types into it", async () => {
    const { run, calls } = launchSetup();
    await run(
      { action: "launch", app: "kitty", place: "right" },
      { action: "type", text: "htop", submit: true },
    );
    expect(calls).toEqual([
      "wm: split horizontal",
      "wm: [con_id=2] focus",
      "type: htop",
      "key: Return",
    ]);
  });

  it("moves the new window left or up after opening it", async () => {
    const { run, calls } = launchSetup();
    await run({ action: "launch", app: "kitty", place: "above" });
    expect(calls).toEqual(["wm: split vertical", "wm: [con_id=2] focus", "wm: move up"]);
  });
});

describe("rounds", () => {
  const step = (url: string): Step => ({ action: "open_url", url, new_tab: false });
  const plan = (url: string, continues: boolean): Plan => ({
    steps: [step(url)],
    origin: "planner",
    request: "play jazz",
    ...(continues ? { continues: true } : {}),
  });

  function roundsSetup(replies: Plan[]) {
    const histories: (readonly string[] | undefined)[] = [];
    const planner: Resolver = {
      name: "planner",
      resolve: async (_u, ctx) => {
        histories.push(ctx.history);
        const next = replies.shift();
        return next ? { kind: "plan", plan: next } : { kind: "ignore", reason: "none" };
      },
    };
    const ran: string[] = [];
    const deps = {
      desktop: fakeDesktop().desktop,
      apps: fakeApps().apps,
      browser: fakeBrowser().browser,
      router: new IntentRouter([planner]),
      executor: {
        execute: async (p: Plan) => void ran.push(...p.steps.map((s) => JSON.stringify(s))),
        describe: (s: Step) => (s.action === "open_url" ? `open ${s.url}` : s.action),
      },
      waitForPage: async () => {},
    };
    return { deps, ran, histories };
  }
  const utterance = { raw: "play jazz", text: "play jazz" };
  const signal = () => new AbortController().signal;

  it("asks again with what was done when a plan continues", async () => {
    const { deps, ran, histories } = roundsSetup([plan("b", false)]);
    const plans = await runRounds(plan("a", true), utterance, deps, signal());
    expect(plans).toHaveLength(2);
    expect(ran).toHaveLength(2);
    expect(histories).toEqual([["open a"]]);
  });

  it("stops when the planner repeats itself", async () => {
    const { deps } = roundsSetup([plan("a", true)]);
    expect(await runRounds(plan("a", true), utterance, deps, signal())).toHaveLength(1);
  });

  it("stops after MAX_ROUNDS", async () => {
    const replies = Array.from({ length: 10 }, (_, i) => plan(`p${i}`, true));
    const { deps } = roundsSetup(replies);
    expect(await runRounds(plan("a", true), utterance, deps, signal())).toHaveLength(MAX_ROUNDS);
  });
});

describe("window sizes in the view", () => {
  it("says how much of the space each tiled window takes", async () => {
    const { sizeOf } = await import("../src/intent/describe.ts");
    const left = windowInfo({
      id: 1,
      app: "firefox",
      rect: { x: 0, y: 0, width: 1200, height: 1000 },
    });
    const right = windowInfo({
      id: 2,
      app: "kitty",
      rect: { x: 1200, y: 0, width: 800, height: 500 },
    });
    const below = windowInfo({
      id: 3,
      app: "kitty",
      rect: { x: 1200, y: 500, width: 800, height: 500 },
    });
    expect(sizeOf(left, [left, right, below])).toEqual(["60% wide"]);
    expect(sizeOf(right, [left, right, below])).toEqual(["40% wide", "50% tall"]);
    expect(sizeOf(left, [left])).toEqual([]);
  });
});

describe("page refs in plans", () => {
  const parse = (step: unknown) => StepSchema.safeParse(step).success;

  it("accepts a ref on click, type, key and scroll, and select with a ref and option", () => {
    expect(parse({ action: "click", ref: 13 })).toBe(true);
    expect(parse({ action: "click", target: "Sign in" })).toBe(true);
    expect(parse({ action: "click", ref: 13, target: "Play" })).toBe(true);
    expect(parse({ action: "type", ref: 14, text: "cats", submit: true })).toBe(true);
    expect(parse({ action: "key", ref: 14, combos: ["Escape"] })).toBe(true);
    expect(parse({ action: "scroll", ref: 3, direction: "down", amount: 4 })).toBe(true);
    expect(parse({ action: "select", ref: 7, option: "Newest" })).toBe(true);
  });

  it("rejects a click with neither, and bad refs", () => {
    expect(parse({ action: "click" })).toBe(false);
    expect(parse({ action: "click", ref: 0 })).toBe(false);
    expect(parse({ action: "click", ref: 1.5 })).toBe(false);
    expect(parse({ action: "select", ref: 7 })).toBe(false);
  });

  it("tells the planner about refs", () => {
    const prompt = systemPrompt("sway");
    expect(prompt).toContain('[12] button "Play"');
    expect(prompt).toContain("- select {ref, option}");
    expect(prompt).toContain("- click {target?, ref?, button?, double?}");
    expect(prompt).not.toContain('"page:"');
  });
});
