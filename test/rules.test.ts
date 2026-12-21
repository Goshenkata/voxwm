import { describe, expect, it } from "vitest";
import type { Step } from "../src/actions/schema.ts";
import { isNoise, normalizeText, toUtterance } from "../src/intent/normalize.ts";
import { BUILTIN_RULES, macroRules, matchControl, RuleResolver } from "../src/intent/rules.ts";
import { resolveContext, windowInfo } from "./helpers.ts";

const windows = [
  windowInfo({ id: 7, app: "firefox", title: "GitHub — Mozilla Firefox", focused: true }),
  windowInfo({ id: 8, app: "kitty", title: "btop", workspace: "2" }),
];

const resolver = new RuleResolver([
  ...macroRules([{ phrase: "New tab", steps: [{ action: "key", combos: ["ctrl+t"] }] }]),
  ...BUILTIN_RULES,
]);

async function steps(raw: string): Promise<readonly Step[] | undefined> {
  const intent = await resolver.resolve(toUtterance(raw), resolveContext(windows));
  return intent?.kind === "plan" ? intent.plan.steps : undefined;
}

describe("normalizeText", () => {
  it.each([
    ["Um, could you go to Workspace 3, please?", "go to workspace 3"],
    ["Okay so, uh, focus left.", "focus left"],
    ["Okay.", "okay"],
    ["control-shift-T", "control shift t"],
  ])("%j → %j", (raw, expected) => expect(normalizeText(raw)).toBe(expected));
});

describe("isNoise", () => {
  it.each(["[BLANK_AUDIO]", "(music)", "Thank you.", "you", ""])("%j is noise", (raw) =>
    expect(isNoise(toUtterance(raw))).toBe(true),
  );
  it("keeps real commands", () =>
    expect(isNoise(toUtterance("Thank you, close this window"))).toBe(false));
});

describe("built-in rules", () => {
  it.each<[string, Step[]]>([
    ["Go to workspace three.", [{ action: "focus_workspace", workspace: 3 }]],
    ["got workspace one", [{ action: "focus_workspace", workspace: 1 }]],
    ["got a workspace for", [{ action: "focus_workspace", workspace: 4 }]],
    ["got to space three", [{ action: "focus_workspace", workspace: 3 }]],
    ["go to work space 2", [{ action: "focus_workspace", workspace: 2 }]],
    ["workspace number 2", [{ action: "focus_workspace", workspace: 2 }]],
    ["Switch to workspace too", [{ action: "focus_workspace", workspace: 2 }]],
    ["workspace music", [{ action: "focus_workspace", workspace: "music" }]],
    [
      "Move this window to workspace 4 and follow",
      [{ action: "move_to_workspace", workspace: 4, follow: true }],
    ],
    ["focus left", [{ action: "focus_direction", direction: "left" }]],
    ["move window up", [{ action: "move_window", direction: "up" }]],
    ["fullscreen", [{ action: "window", op: "fullscreen" }]],
    ["Close this window.", [{ action: "window", op: "close" }]],
    ["make it narrower", [{ action: "resize", change: "shrink", dimension: "width" }]],
    ["scroll down 3", [{ action: "scroll", direction: "down", amount: 3 }]],
    ["page down", [{ action: "key", combos: ["Page_Down"] }]],
    ["Press control shift T.", [{ action: "key", combos: ["ctrl+shift+t"] }]],
    ["press ctrl l then ctrl c", [{ action: "key", combos: ["ctrl+l", "ctrl+c"] }]],
    ["Type Hello, World!", [{ action: "type", text: "Hello, World!" }]],
    ["Type ls -la and press enter.", [{ action: "type", text: "ls -la", submit: true }]],
    ["open firefox", [{ action: "launch", app: "Firefox" }]],
    ["switch to kitty", [{ action: "focus_window", query: "kitty" }]],
    ["new tab", [{ action: "key", combos: ["ctrl+t"] }]],
    // Naming a window: the focused firefox needs no target, kitty on workspace 2 does.
    ["Close Firefox.", [{ action: "window", op: "close" }]],
    ["kill kitty", [{ action: "window", op: "close", window: "kitty" }]],
    ["close it", [{ action: "window", op: "close" }]],
    ["Move this to the left.", [{ action: "move_window", direction: "left" }]],
    ["move to the right", [{ action: "move_window", direction: "right" }]],
    ["move kitty to the left", [{ action: "move_window", direction: "left", window: "kitty" }]],
    ["move btop right", [{ action: "move_window", direction: "right", window: "kitty" }]],
    [
      "send kitty to workspace 1",
      [{ action: "move_to_workspace", workspace: 1, follow: false, window: "kitty" }],
    ],
    ["fullscreen kitty", [{ action: "window", op: "fullscreen", window: "kitty" }]],
    ["make it float", [{ action: "window", op: "floating" }]],
    ["exit fullscreen", [{ action: "window", op: "fullscreen" }]],
    ["next workspace", [{ action: "workspace_step", to: "next" }]],
    ["last workspace", [{ action: "workspace_step", to: "back" }]],
    ["What's open?", [{ action: "show_windows" }]],
    // Built-in shortcuts.
    ["close the tab", [{ action: "key", combos: ["ctrl+w"] }]],
    ["Reload the page.", [{ action: "key", combos: ["F5"] }]],
    ["go back", [{ action: "history", direction: "back" }]],
    ["undo that", [{ action: "key", combos: ["ctrl+z"] }]],
    ["zoom in", [{ action: "key", combos: ["ctrl+plus"] }]],
    ["copy", [{ action: "key", combos: ["ctrl+c"] }]],
    ["go to the address bar", [{ action: "key", combos: ["ctrl+l"] }]],
  ])("%j", async (raw, expected) => {
    expect(await steps(raw)).toEqual(expected);
  });

  it("passes unknown apps and windows on to the planner", async () => {
    expect(await steps("open spotify")).toBeUndefined();
    expect(await steps("focus the calculator")).toBeUndefined();
    expect(await steps("press banana")).toBeUndefined();
    expect(await steps("what is the weather")).toBeUndefined();
    expect(await steps("go to workspace banana")).toBeUndefined(); // no such workspace
    expect(await steps("close spotify")).toBeUndefined(); // not open
    expect(await steps("move the calculator left")).toBeUndefined();
  });

  it("hears common mishearings of numbers", async () => {
    expect(await steps("go to workspace free")).toEqual([
      { action: "focus_workspace", workspace: 3 },
    ]);
  });

  it("marks macros and rules with their origin", async () => {
    const macro = await resolver.resolve(toUtterance("new tab"), resolveContext());
    const rule = await resolver.resolve(toUtterance("focus left"), resolveContext());
    expect(macro?.kind === "plan" && macro.plan.origin).toBe("macro");
    expect(rule?.kind === "plan" && rule.plan.origin).toBe("rule");
  });
});

describe("matchControl", () => {
  it.each([
    ["Stop.", "stop"],
    ["never mind", "stop"],
    ["Yes.", "yes"],
    ["Okay.", "yes"],
    ["No!", "no"],
    ["stop listening", "sleep"],
    ["go to workspace 3", undefined],
  ])("%j → %s", (raw, expected) => expect(matchControl(toUtterance(raw))).toBe(expected));
});

describe("shortcuts", () => {
  it("every built-in shortcut is a valid key combo", async () => {
    const { SHORTCUTS } = await import("../src/intent/shortcuts.ts");
    const { parseCombo } = await import("../src/actions/keys.ts");
    for (const shortcut of SHORTCUTS) {
      for (const combo of shortcut.combos) expect(parseCombo(combo), combo).toBeDefined();
    }
  });
});

describe("browser rules", () => {
  // The fake browser has three tabs: the voxwm README on GitHub, Gmail and YouTube.
  it.each<[string, Step[]]>([
    ["tab 3", [{ action: "switch_tab", number: 3 }]],
    ["go to tab number two", [{ action: "switch_tab", number: 2 }]],
    ["the last tab", [{ action: "switch_tab", number: 9 }]],
    ["first tab", [{ action: "switch_tab", number: 1 }]],
    ["Go to the Gmail tab.", [{ action: "switch_tab", tab: "gmail" }]],
    ["switch to my youtube tab", [{ action: "switch_tab", tab: "youtube" }]],
    ["close the youtube tab", [{ action: "close_tab", tab: "youtube" }]],
    ["close all my tabs", [{ action: "close_tab", scope: "all" }]],
    ["close all tabs", [{ action: "close_tab", scope: "all" }]],
    ["close all firefox tabs", [{ action: "close_tab", scope: "all", browser: "firefox" }]],
    ["close other tabs", [{ action: "close_tab", scope: "other" }]],
    [
      "close all other chromium tabs",
      [{ action: "close_tab", scope: "other", browser: "chromium" }],
    ],
    ["close all youtube tabs", [{ action: "close_tab", tab: "youtube", scope: "all" }]],
    ["open github.com", [{ action: "open_url", url: "github.com", new_tab: true }]],
    ["Open Instagram.", [{ action: "open_url", url: "https://www.instagram.com", new_tab: true }]],
    [
      "Go to Instagram.",
      [{ action: "open_url", url: "https://www.instagram.com", new_tab: false }],
    ],
    [
      "Open Instagram in a new tab.",
      [{ action: "open_url", url: "https://www.instagram.com", new_tab: true }],
    ],
    [
      "Go to Instagram in a new tab.",
      [{ action: "open_url", url: "https://www.instagram.com", new_tab: true }],
    ],
    [
      "Open a new tab with Instagram.",
      [{ action: "open_url", url: "https://www.instagram.com", new_tab: true }],
    ],
    [
      "Open GitHub in a new tab.",
      [{ action: "open_url", url: "https://github.com", new_tab: true }],
    ],
    [
      "Go to en.wikipedia.org/wiki/Sway.",
      [{ action: "open_url", url: "en.wikipedia.org/wiki/Sway", new_tab: false }],
    ],
    ["go to archlinux dot org", [{ action: "open_url", url: "archlinux.org", new_tab: false }]],
    ["Search for Arch Linux wiki", [{ action: "web_search", query: "Arch Linux wiki" }]],
    ["click the Sign in button", [{ action: "click", target: "the Sign in button" }]],
  ])("%j", async (raw, expected) => expect(await steps(raw)).toEqual(expected));

  it.each([
    "switch to the weather tab", // no such tab: the planner decides
    "close the music tab", // closing never guesses by meaning
    "tab twelve", // only tabs 1–9 have shortcuts
    "go to the shop", // not an address
    "open letterboxd in a new tab", // never misrouted to switch_tab ("letterboxd in a new")
  ])("%j is left to the planner", async (raw) => expect(await steps(raw)).toBeUndefined());

  it("resolves custom configured sites while letting installed apps win unless a new tab is requested", async () => {
    const custom = new RuleResolver(BUILTIN_RULES, {
      sites: { jira: "https://jira.example.com", firefox: "https://mozilla.org" },
    });
    const jira = await custom.resolve(toUtterance("open jira"), resolveContext(windows));
    expect(jira?.kind === "plan" ? jira.plan.steps : undefined).toEqual([
      { action: "open_url", url: "https://jira.example.com", new_tab: true },
    ]);
    const app = await custom.resolve(toUtterance("open firefox"), resolveContext(windows));
    expect(app?.kind === "plan" ? app.plan.steps : undefined).toEqual([
      { action: "launch", app: "Firefox" },
    ]);
  });

  it("handles terminal CLI tools, shell history commands, enter key, and type-in-window cleanly", async () => {
    const termFocused = [
      windowInfo({ id: 8, app: "kitty", title: "~", focused: true }),
      windowInfo({ id: 7, app: "firefox", title: "Mozilla Firefox", focused: false }),
    ];
    const termResolver = new RuleResolver(BUILTIN_RULES, {
      cliTools: [
        { name: "Antigravity CLI", command: "agy" },
        { name: "Claude Code", command: "claude" },
      ],
      commandHistory: { topCommands: async () => ["paru", "agy", "btop", "fastfetch"] },
    });
    const run = async (raw: string, wins = termFocused) => {
      const intent = await termResolver.resolve(toUtterance(raw), resolveContext(wins));
      return intent?.kind === "plan" ? intent.plan.steps : undefined;
    };

    // Named CLI tools run directly in an open terminal instead of typing "antigravity".
    expect(await run("Can you run the Antigravity CLI?")).toEqual([
      { action: "type", text: "agy", submit: true },
    ]);
    expect(await run("Can you run the Antigravity CLI?", windows)).toEqual([
      { action: "type", text: "agy", submit: true, window: "terminal" },
    ]);

    // Frequent shell history commands run directly when a terminal is focused or targeted.
    expect(await run("Run paru")).toEqual([{ action: "type", text: "paru", submit: true }]);
    expect(await run("Run paru in the current terminal.", windows)).toEqual([
      { action: "type", text: "paru", submit: true, window: "terminal" },
    ]);

    // "Click enter" / "Type enter" in a terminal presses Return instead of vision-clicking or typing "enter".
    expect(await run("Click enter.")).toEqual([{ action: "key", combos: ["Return"] }]);
    expect(await run("Type enter.")).toEqual([{ action: "key", combos: ["Return"] }]);
    // Outside a terminal, explicit "key" still presses Return while bare "click enter" keeps GUI behavior.
    expect(await run("Click the enter key.", windows)).toEqual([
      { action: "key", combos: ["Return"] },
    ]);

    // "Type X in the terminal." strips "in the terminal" and targets the terminal window.
    expect(await run("Type agy in the terminal.", windows)).toEqual([
      { action: "type", text: "agy", window: "terminal" },
    ]);
    expect(await run("Type hello in the terminal.")).toEqual([{ action: "type", text: "hello" }]);
    // When no terminal is open yet, pass to planner rather than typing "in the terminal" literally.
    expect(await run("Type agy in the terminal.", windows.slice(0, 1))).toBeUndefined();
  });

  it("still treats workspaces as workspaces", async () =>
    expect(await steps("go to workspace 3")).toEqual([
      { action: "focus_workspace", workspace: 3 },
    ]));
});

describe("history rules", () => {
  it.each<[string, Step[]]>([
    ["go back", [{ action: "history", direction: "back" }]],
    ["back", [{ action: "history", direction: "back" }]],
    ["Go back a page.", [{ action: "history", direction: "back" }]],
    ["go backwards", [{ action: "history", direction: "back" }]],
    ["go back in history", [{ action: "history", direction: "back", browser: "any" }]],
    ["go back in browser history", [{ action: "history", direction: "back", browser: "any" }]],
    ["go back 2 pages", [{ action: "history", direction: "back", count: 2 }]],
    ["go back two times", [{ action: "history", direction: "back", count: 2 }]],
    ["go back twice", [{ action: "history", direction: "back", count: 2 }]],
    ["go two pages back", [{ action: "history", direction: "back", count: 2 }]],
    ["go back to pages", [{ action: "history", direction: "back", count: 2 }]],
    ["go back by 3 steps", [{ action: "history", direction: "back", count: 3 }]],
    ["go forward", [{ action: "history", direction: "forward" }]],
    ["forward", [{ action: "history", direction: "forward" }]],
    ["go forward a page", [{ action: "history", direction: "forward" }]],
    ["go forward in history", [{ action: "history", direction: "forward", browser: "any" }]],
    ["go forward 2 pages", [{ action: "history", direction: "forward", count: 2 }]],
    ["navigate forward thrice", [{ action: "history", direction: "forward", count: 3 }]],
    ["go back in firefox", [{ action: "history", direction: "back", browser: "firefox" }]],
    [
      "go back 2 pages in firefox",
      [{ action: "history", direction: "back", count: 2, browser: "firefox" }],
    ],
    ["go forward in chrome", [{ action: "history", direction: "forward", browser: "chromium" }]],
    [
      "go back in chrome's history",
      [{ action: "history", direction: "back", browser: "chromium" }],
    ],
    [
      "go back 3 pages in the browser",
      [{ action: "history", direction: "back", count: 3, browser: "any" }],
    ],
  ])("%j", async (raw, expected) => expect(await steps(raw)).toEqual(expected));

  it.each([
    "go back 50 pages", // exceeds MAX_HISTORY_STEPS
    "go back 0 pages",
    "go back to workspace 2",
    "go back to", // incomplete phrase, never misparsed as count 2
  ])("%j is left to the planner", async (raw) => expect(await steps(raw)).toBeUndefined());
});

describe("media rules", () => {
  const media = (op: string, seconds?: number): Step[] => [
    { action: "media", op, ...(seconds === undefined ? {} : { seconds }) } as Step,
  ];

  it.each<[string, Step[]]>([
    ["play", media("play")],
    ["Play.", media("play")],
    ["resume", media("play")],
    ["play the video", media("play")],
    ["unpause it", media("play")],
    ["pause", media("pause")],
    ["Pause the music.", media("pause")],
    ["stop playing", media("pause")],
    ["next video", media("next")],
    ["next track", media("next")],
    ["play the next song", media("next")],
    ["skip this video", media("next")],
    ["skip", media("next")],
    ["previous video", media("previous")],
    ["play the previous track", media("previous")],
    ["skip ahead 30 seconds", media("seek", 30)],
    ["skip forward 10 seconds", media("seek", 10)],
    ["skip 15 seconds", media("seek", 15)],
    ["fast forward thirty seconds", media("seek", 30)],
    ["skip ahead a minute", media("seek", 60)],
    ["forward two minutes", media("seek", 120)],
    ["skip back 10 seconds", media("seek", -10)],
    ["go back 30 seconds", media("seek", -30)],
    ["rewind a minute", media("seek", -60)],
    ["back 5 seconds", media("seek", -5)],
    ["mute", media("mute")],
    ["mute the video", media("mute")],
    ["unmute", media("unmute")],
    ["unmute it", media("unmute")],
  ])("%j", async (raw, expected) => expect(await steps(raw)).toEqual(expected));

  it.each([
    "play some jazz on youtube", // needs a search: the planner's job
    "play jazz",
    "play the video from yesterday",
    "next tab",
    "skip 90 minutes",
    "skip ahead banana seconds",
    "skip ahead 0 seconds",
    "stop",
    "continue", // "keep going" belongs to the agent loop
  ])("%j is not a media step", async (raw) => {
    const result = await steps(raw);
    expect(result?.some((step) => step.action === "media") ?? false).toBe(false);
  });

  it("leaves history alone", async () => {
    expect(await steps("go back")).toEqual([{ action: "history", direction: "back" }]);
    expect(await steps("go back 2 pages")).toEqual([
      { action: "history", direction: "back", count: 2 },
    ]);
  });
});

describe("apps by role", () => {
  const withKitty = [...windows, windowInfo({ id: 9, app: "kitty", title: "~", workspace: "4" })];
  const stepsIn = async (raw: string) => {
    const intent = await resolver.resolve(toUtterance(raw), resolveContext(withKitty));
    return intent?.kind === "plan" ? intent.plan.steps : undefined;
  };
  it("closes the terminal by its role", async () =>
    expect(await stepsIn("close the terminal")).toEqual([
      { action: "window", op: "close", window: "kitty" },
    ]));

  it("preserves spatial, other, and workspace qualifiers for multi-window commands", async () => {
    const twoFirefoxes = [
      windowInfo({
        id: 10,
        app: "firefox",
        title: "YouTube",
        workspace: "1",
        focused: false,
        rect: { x: 0, y: 0, width: 960, height: 1200 },
      }),
      windowInfo({
        id: 11,
        app: "firefox",
        title: "GitHub",
        workspace: "1",
        focused: true,
        rect: { x: 960, y: 0, width: 960, height: 1200 },
      }),
      windowInfo({ id: 20, app: "kitty", title: "zsh", workspace: "1", focused: false }),
      windowInfo({ id: 21, app: "kitty", title: "zsh", workspace: "2", focused: false }),
    ];
    const resolve = async (raw: string) => {
      const intent = await resolver.resolve(toUtterance(raw), resolveContext(twoFirefoxes));
      return intent?.kind === "plan" ? intent.plan.steps : undefined;
    };
    expect(await resolve("close the firefox on the left")).toEqual([
      { action: "window", op: "close", window: "the firefox on the left" },
    ]);
    expect(await resolve("close the other firefox")).toEqual([
      { action: "window", op: "close", window: "the other firefox" },
    ]);
    expect(await resolve("focus the firefox on the left")).toEqual([
      { action: "focus_window", query: "the firefox on the left" },
    ]);
    expect(await resolve("close the terminal on workspace 2")).toEqual([
      { action: "window", op: "close", window: "the terminal on workspace 2" },
    ]);
  });
});

describe("programs inside a terminal", () => {
  it("leaves 'quit <program>' to the planner instead of closing the terminal", async () => {
    expect(await steps("quit btop")).toBeUndefined();
    expect(await steps("close btop")).toBeUndefined();
  });

  it("still closes the terminal when it is named", async () => {
    expect(await steps("kill kitty")).toEqual([{ action: "window", op: "close", window: "kitty" }]);
    expect(await steps("close the terminal")).toEqual([
      { action: "window", op: "close", window: "kitty" },
    ]);
  });

  it("still finds the terminal by title for other window operations", async () => {
    expect(await steps("fullscreen btop")).toEqual([
      { action: "window", op: "fullscreen", window: "kitty" },
    ]);
  });
});

describe("resizing", () => {
  it.each([
    ["make it bigger", [{ action: "resize", change: "grow", dimension: "size" }]],
    ["make this one smaller", [{ action: "resize", change: "shrink", dimension: "size" }]],
    [
      "make it wider by 20 percent",
      [{ action: "resize", change: "grow", dimension: "width", amount: 20 }],
    ],
    [
      "make the terminal bigger",
      [{ action: "resize", change: "grow", dimension: "size", window: "kitty" }],
    ],
    [
      "make the terminal 30 percent wide",
      [{ action: "resize", change: "set", dimension: "width", amount: 30, window: "kitty" }],
    ],
    [
      "make this take up 70 percent of the screen",
      [{ action: "resize", change: "set", dimension: "size", amount: 70 }],
    ],
    [
      "resize it to 40 percent tall",
      [{ action: "resize", change: "set", dimension: "height", amount: 40 }],
    ],
  ])("%j", async (raw, expected) => expect(await steps(raw)).toEqual(expected));
});
