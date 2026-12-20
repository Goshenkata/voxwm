import { describe, expect, it } from "vitest";
import { BrowserIntegration, pairWindows } from "../src/integrations/browser.ts";
import {
  KittyIntegration,
  type KittyOsWindow,
  type KittyRemote,
  type KittyWindow,
  pairKitty,
} from "../src/integrations/kitty.ts";
import type { WindowIntegration } from "../src/integrations/types.ts";
import { DesktopView } from "../src/integrations/view.ts";
import { fakeBrowser, tab, WORKSPACES, windowInfo } from "./helpers.ts";

const signal = () => new AbortController().signal;

describe("browser integration", () => {
  const firefoxA = windowInfo({ id: 10, app: "firefox", title: "GitHub — Mozilla Firefox" });
  const firefoxB = windowInfo({
    id: 11,
    app: "firefox",
    title: "Adele - YouTube — Mozilla Firefox",
    focused: true,
  });
  const tabs = [
    tab({
      id: 1,
      windowId: 1,
      index: 0,
      title: "GitHub",
      url: "https://github.com/",
      active: true,
    }),
    tab({ id: 2, windowId: 1, index: 1, title: "Inbox", url: "https://mail.google.com/" }),
    tab({
      id: 3,
      windowId: 2,
      index: 0,
      title: "Adele - YouTube",
      url: "https://www.youtube.com/r",
      active: true,
    }),
  ];

  it("pairs each browser window with its tabs by the active tab's title", () => {
    const groups = [tabs.filter((t) => t.windowId === 1), tabs.filter((t) => t.windowId === 2)];
    const pairs = pairWindows([firefoxA, firefoxB], groups);
    expect(pairs.get(10)?.map((t) => t.id)).toEqual([1, 2]);
    expect(pairs.get(11)?.map((t) => t.id)).toEqual([3]);
  });

  it("lists tabs under their window and page items under the focused one", async () => {
    const { browser } = fakeBrowser(tabs, {
      handles: (b) => b === "firefox",
      elements: async () => ['[1] link "Adele - Hello"', '[2] button "Search"'],
    });
    const lines = await new BrowserIntegration(browser).describe({
      windows: [firefoxA, firefoxB],
      focused: firefoxB,
      signal: signal(),
    });
    expect(lines.get(10)).toEqual([
      "tab 1: GitHub (github.com) [current]",
      "tab 2: Inbox (mail.google.com)",
    ]);
    expect(lines.get(11)).toEqual([
      "tab 1: Adele - YouTube (youtube.com) [current]",
      '[1] link "Adele - Hello"',
      '[2] button "Search"',
    ]);
  });

  it("asks for and shows at most pageItems numbered elements, field values included", async () => {
    const asked: (number | undefined)[] = [];
    const { browser } = fakeBrowser(tabs, {
      handles: () => true,
      elements: async (_b, _s, limit) => {
        asked.push(limit);
        return ['[1] textbox "Search" = "jazz"', '[2] button "Go"', '[3] link "Extra"'];
      },
    });
    const lines = await new BrowserIntegration(browser, { pageItems: 2 }).describe({
      windows: [firefoxB],
      focused: firefoxB,
      signal: signal(),
    });
    expect(asked).toEqual([2]);
    expect(lines.get(11)?.slice(1)).toEqual(['[1] textbox "Search" = "jazz"', '[2] button "Go"']);
  });

  it("caps the tabs per window", async () => {
    const many = Array.from({ length: 5 }, (_, i) =>
      tab({ id: i + 1, index: i, title: `T${i}`, active: i === 0 }),
    );
    const lines = await new BrowserIntegration(fakeBrowser(many).browser, {
      tabsPerWindow: 2,
    }).describe({
      windows: [windowInfo({ id: 1, app: "firefox", title: "T0 — Mozilla Firefox" })],
      focused: undefined,
      signal: signal(),
    });
    expect(lines.get(1)).toEqual(["tab 1: T0 [current]", "tab 2: T1", "… 3 more tabs"]);
  });
});

describe("desktop view", () => {
  const windows = [
    windowInfo({ id: 1, app: "firefox", title: "GitHub", focused: true }),
    windowInfo({ id: 2, app: "kitty", title: "~", workspace: "2" }),
  ];
  const snapshot = { windows, workspaces: WORKSPACES, focused: windows[0] };
  const integration = (id: string, lines: Record<number, string[]>): WindowIntegration => ({
    id,
    describe: async () => new Map(Object.entries(lines).map(([k, v]) => [Number(k), v])),
  });

  it("puts each integration's lines under its windows", async () => {
    const view = new DesktopView([
      integration("browser", { 1: ["tab 1: GitHub [current]"] }),
      integration("terminal", { 2: ["$ ls", "README.md"] }),
    ]);
    const text = await view.describe(snapshot, signal());
    expect(text).toContain('firefox "GitHub" (full, focused)\n      tab 1: GitHub [current]');
    expect(text).toContain('kitty "~" (full)\n      $ ls\n      README.md');
  });

  it("goes on without an integration that fails", async () => {
    const broken: WindowIntegration = {
      id: "broken",
      describe: async () => {
        throw new Error("app not running");
      },
    };
    const text = await new DesktopView([broken]).describe(snapshot, signal());
    expect(text).toContain('firefox "GitHub" (full, focused)');
  });
});

describe("kitty integration", () => {
  const os = (
    id: number,
    pane: Partial<KittyWindow> & { id: number; title: string },
    focused = false,
  ): KittyOsWindow => ({
    id,
    is_focused: focused,
    tabs: [{ id, title: pane.title, is_active: true, windows: [{ is_active: true, ...pane }] }],
  });
  const remote = (
    instances: Record<string, { pid: number; list: KittyOsWindow[] }>,
    texts: Record<string, string> = {},
  ): KittyRemote => ({
    sockets: async () => Object.keys(instances),
    pid: async (socket) => instances[socket]?.pid,
    list: async (socket) => {
      const instance = instances[socket];
      if (!instance) throw new Error("connection refused");
      return instance.list;
    },
    text: async (_socket, window, extent) => texts[`${window} ${extent}`] ?? "",
    focusWindow: async () => {},
    focusTab: async () => {},
  });

  it("shows the last command and the end of its output", async () => {
    const output = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
    const kitty = remote(
      {
        "/run/kitty-100": {
          pid: 100,
          list: [
            os(1, {
              id: 7,
              title: "~/src",
              cwd: "/home/u/src",
              at_prompt: true,
              last_reported_cmdline: "make test",
              last_cmd_exit_status: 2,
            }),
          ],
        },
      },
      { "7 last_cmd_output": `${output}\n\n` },
    );
    const lines = await new KittyIntegration(kitty, { outputLines: 3 }).describe({
      windows: [windowInfo({ id: 5, app: "kitty", title: "~/src", pid: 100, focused: true })],
      focused: undefined,
      signal: signal(),
    });
    expect(lines.get(5)).toEqual([
      "at the prompt in /home/u/src",
      "$ make test [exit 2]",
      "> line 28",
      "> line 29",
      "> line 30",
    ]);
  });

  it("shows a running command, and no screen text for full-screen programs", async () => {
    const kitty = remote(
      {
        "/run/kitty-100": {
          pid: 100,
          list: [
            os(1, {
              id: 1,
              title: "sudo pacman -Syu",
              at_prompt: false,
              last_reported_cmdline: "sudo pacman -Syu",
            }),
            os(2, {
              id: 2,
              title: "nvim notes.md",
              at_prompt: false,
              in_alternate_screen: true,
              last_reported_cmdline: "nvim notes.md",
            }),
          ],
        },
      },
      { "1 screen": "checking dependencies...\n:: Proceed with installation? [Y/n]" },
    );
    const lines = await new KittyIntegration(kitty, { otherOutputLines: 2 }).describe({
      windows: [
        windowInfo({ id: 5, app: "kitty", title: "sudo pacman -Syu", pid: 100 }),
        windowInfo({ id: 6, app: "kitty", title: "nvim notes.md", pid: 100 }),
      ],
      focused: undefined,
      signal: signal(),
    });
    expect(lines.get(5)).toEqual([
      "running: sudo pacman -Syu",
      "> checking dependencies...",
      "> :: Proceed with installation? [Y/n]",
    ]);
    expect(lines.get(6)).toEqual(["running: nvim notes.md", "(full-screen program)"]);
  });

  it("pairs windows by process, then title, and skips stale sockets", () => {
    const a = os(1, { id: 1, title: "htop" });
    const b = os(2, { id: 2, title: "~" });
    const pairs = pairKitty(
      [
        windowInfo({ id: 10, app: "kitty", title: "~", pid: 200 }),
        windowInfo({ id: 11, app: "kitty", title: "htop", pid: 200 }),
        windowInfo({ id: 12, app: "kitty", title: "~", pid: 999 }),
      ],
      [{ socket: "s", pid: 200, osWindows: [a, b] }],
    );
    expect(pairs.get(10)?.os).toBe(b);
    expect(pairs.get(11)?.os).toBe(a);
    expect(pairs.has(12)).toBe(false);
  });

  it("adds nothing without remote-control sockets", async () => {
    const lines = await new KittyIntegration(
      remote({ "/run/kitty-dead": undefined as never }),
    ).describe({
      windows: [windowInfo({ id: 5, app: "kitty", title: "~" })],
      focused: undefined,
      signal: signal(),
    });
    expect(lines.size).toBe(0);
  });
});
