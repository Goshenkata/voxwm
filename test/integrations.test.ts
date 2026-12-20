import { describe, expect, it } from "vitest";
import { BrowserIntegration, pairWindows } from "../src/integrations/browser.ts";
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
      elements: async () => ["link: Adele - Hello", "button: Search"],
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
      'page: link "Adele - Hello"',
      'page: button "Search"',
    ]);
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
