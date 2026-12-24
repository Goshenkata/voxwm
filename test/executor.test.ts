import { describe, expect, it } from "vitest";
import { Executor, type SafetyPolicy } from "../src/actions/executor.ts";
import { actionHandlers } from "../src/actions/handlers.ts";
import type { Plan, PlanOrigin, Step } from "../src/actions/schema.ts";
import {
  type BrowserName,
  describePageAction,
  type PageControl,
  StaleRefError,
  type TabSource,
} from "../src/browser/types.ts";
import { CancelledError } from "../src/core/types.ts";
import type { ElementLocator } from "../src/vision/locator.ts";
import { fakeApps, fakeBrowser, fakeDesktop, TABS, windowInfo } from "./helpers.ts";

const policy: SafetyPolicy = { confirm: "risky", terminals: ["kitty"] };

function setup(
  options: {
    answer?: boolean;
    focusedApp?: string;
    locate?: ElementLocator["locate"];
    page?: Partial<PageControl>;
    connected?: BrowserName[];
    tabOverrides?: Partial<TabSource>;
  } = {},
) {
  const { desktop, calls } = fakeDesktop([
    windowInfo({ id: 5, app: options.focusedApp ?? "firefox", focused: true }),
    windowInfo({ id: 6, app: "kitty", title: "shell" }),
  ]);
  const { apps, launched } = fakeApps();
  const { browser, calls: browserCalls } = fakeBrowser(
    TABS,
    options.page,
    options.connected ?? ["firefox"],
    options.tabOverrides,
  );
  const questions: string[] = [];
  const notes: string[] = [];
  const executor = new Executor({
    desktop,
    apps,
    locator: { locate: options.locate ?? (async () => ({ x: 10, y: 20 })) },
    browser,
    handlers: actionHandlers,
    policy,
    confirm: async (question) => {
      questions.push(question);
      calls.push(`asked: ${question}`);
      return options.answer ?? true;
    },
    notify: (title, body) => notes.push(`${title}: ${body}`),
    launchWaitMs: 0,
  });
  const run = (origin: PlanOrigin, ...steps: Step[]) => {
    const plan: Plan = { steps, origin, request: "test" };
    return executor.execute(plan, new AbortController().signal);
  };
  return { run, calls, browserCalls, questions, launched, notes, executor };
}

describe("Executor", () => {
  it("runs safe steps in order without asking", async () => {
    const { run, calls, launched } = setup();
    await run(
      "planner",
      { action: "focus_workspace", workspace: 2 },
      { action: "key", combos: ["ctrl+t"] },
      { action: "type", text: "hello" },
      { action: "launch", app: "Firefox" },
      { action: "focus_window", query: "kitty" },
    );
    expect(calls).toEqual([
      "wm: workspace number 2",
      "key: ctrl+t",
      "type: hello",
      "wm: [con_id=6] focus",
    ]);
    expect(launched).toEqual(["Firefox"]);
  });

  it("closes windows without asking", async () => {
    const { run, calls } = setup();
    await run("rule", { action: "window", op: "close" });
    await run("planner", { action: "window", op: "close", window: "kitty" });
    expect(calls).toEqual(["wm: kill", "wm: [con_id=6] kill"]);
  });

  it("acts on a named window, preferring the focused one among matches", async () => {
    const { run, calls } = setup();
    await run(
      "rule",
      { action: "move_window", direction: "left", window: "kitty" },
      { action: "window", op: "fullscreen", window: "firefox" },
      { action: "move_to_workspace", workspace: 3, window: "shell" },
      { action: "workspace_step", to: "back" },
    );
    expect(calls).toEqual([
      "wm: [con_id=6] move left",
      "wm: [con_id=5] fullscreen toggle",
      "wm: [con_id=6] move container to workspace number 3",
      "wm: workspace back_and_forth",
    ]);
    await expect(run("rule", { action: "window", op: "close", window: "gimp" })).rejects.toThrow(
      /no open window/,
    );
  });

  it("shows the open windows as text", async () => {
    const { run, notes } = setup();
    await run("rule", { action: "show_windows" });
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/firefox .*focused/);
    expect(notes[0]).toMatch(/kitty "shell"/);
  });

  it("stops the plan when the user says no", async () => {
    const { run, calls } = setup({ answer: false });
    await expect(
      run(
        "planner",
        { action: "key", combos: ["ctrl+w"] },
        { action: "focus_workspace", workspace: 1 },
      ),
    ).rejects.toBeInstanceOf(CancelledError);
    expect(calls).toEqual(["asked: press ctrl+w?"]);
  });

  it("asks before a planned Enter or destructive shortcut, not a spoken one", async () => {
    const planned = setup();
    await planned.run("planner", { action: "type", text: "rm -rf build", submit: true });
    expect(planned.questions).toHaveLength(1);

    const spoken = setup();
    await spoken.run("rule", { action: "type", text: "hello", submit: true });
    await spoken.run("planner", { action: "key", combos: ["ctrl+t"] });
    expect(spoken.questions).toHaveLength(0);

    const destructive = setup();
    await destructive.run("planner", { action: "key", combos: ["ctrl+w"] });
    await destructive.run("planner", { action: "key", combos: ["super+shift+q"] });
    expect(destructive.questions).toHaveLength(2);
  });

  it("asks before Enter in a terminal even when spoken", async () => {
    const { run, questions } = setup({ focusedApp: "kitty" });
    await run("rule", { action: "key", combos: ["Return"] });
    expect(questions).toHaveLength(1);
  });

  it("moves the pointer before asking about a planned click", async () => {
    const { run, calls } = setup();
    await run("planner", { action: "click", target: "Sign in" });
    expect(calls).toEqual(["move: 10,20", "asked: click Sign in here?", "click: left x1"]);
  });

  it("clicks by name in a browser page without a screenshot", async () => {
    const clicked: string[] = [];
    const { run, calls } = setup({
      page: {
        handles: (b) => b === "firefox",
        click: async (b, target) => {
          clicked.push(`${b}: ${target}`);
          return true;
        },
      },
    });
    await run("rule", { action: "click", target: "Sign in" });
    expect(clicked).toEqual(["firefox: Sign in"]);
    expect(calls).toEqual([]); // no pointer move, no question
  });

  it("clicks a numbered page element, and confirms it first when planned", async () => {
    const acted: string[] = [];
    const { run, calls } = setup({
      page: {
        handles: (b) => b === "firefox",
        act: async (b, action) => void acted.push(`${b}: ${describePageAction(action)}`),
      },
    });
    await run("planner", { action: "click", ref: 12 });
    expect(acted).toEqual(["firefox: click [12]"]);
    expect(calls).toEqual(["asked: click [12]?"]);
  });

  it("types into, presses keys on, scrolls and selects page elements", async () => {
    const acted: string[] = [];
    const { run, calls } = setup({
      page: {
        handles: () => true,
        act: async (_b, action) => void acted.push(describePageAction(action)),
      },
    });
    await run("rule", { action: "type", ref: 14, text: "jazz", submit: true });
    await run("rule", { action: "key", ref: 14, combos: ["Escape"] });
    await run("rule", { action: "scroll", ref: 3, direction: "down" });
    await run("rule", { action: "select", ref: 7, option: "Newest" });
    expect(acted).toEqual([
      'type into [14] "jazz"',
      "focus [14]",
      "scroll down 5 at [3]",
      'select "Newest" in [7]',
    ]);
    expect(calls).toEqual(["key: Return", "key: Escape"]); // the page typed; Enter and Escape are real keys
  });

  it("fails clearly on a stale ref, or when no page is controllable, and falls back to the name", async () => {
    const stale = async () => {
      throw new StaleRefError(12);
    };
    const first = setup({ page: { handles: () => true, act: stale } });
    await expect(first.run("rule", { action: "click", ref: 12 })).rejects.toThrow(/\[12\] is gone/);
    const named: string[] = [];
    const second = setup({
      page: {
        handles: () => true,
        act: stale,
        click: async (_b, target) => {
          named.push(target);
          return true;
        },
      },
    });
    await second.run("rule", { action: "click", ref: 12, target: "Play" });
    expect(named).toEqual(["Play"]);
    const none = setup();
    await expect(none.run("rule", { action: "click", ref: 1 })).rejects.toThrow(/controllable/);
    await expect(none.run("rule", { action: "select", ref: 1, option: "x" })).rejects.toThrow(
      /controllable/,
    );
  });

  it("falls back to vision when the page has no such element, gating only once", async () => {
    const { run, calls } = setup({
      page: { handles: () => true, click: async () => false },
    });
    await run("rule", { action: "click", target: "Sign in" });
    expect(calls).toEqual(["move: 10,20", "click: left x1"]);

    const planned = setup({
      page: { handles: () => true, click: async () => false },
    });
    await planned.run("planner", { action: "click", target: "Sign in" });
    expect(planned.calls).toEqual(['asked: click "Sign in"?', "move: 10,20", "click: left x1"]);
  });

  it("fails clearly when the target is not on screen", async () => {
    const { run } = setup({ locate: async () => undefined });
    await expect(run("planner", { action: "click", target: "Nope" })).rejects.toThrow(
      /couldn't find/,
    );
  });

  it("navigates browser history via the extension when a connected browser is focused", async () => {
    const { run, calls, browserCalls, questions, executor } = setup({
      focusedApp: "firefox",
      connected: ["firefox"],
    });
    await run("rule", { action: "history", direction: "back" });
    await run("planner", { action: "history", direction: "forward", count: 3 });
    expect(browserCalls).toEqual(["tab: firefox back 1", "tab: firefox forward 3"]);
    expect(calls).toEqual([]);
    expect(questions).toEqual([]);
    expect(executor.describe({ action: "history", direction: "back" })).toBe("back");
    expect(
      executor.describe({ action: "history", direction: "forward", count: 2, browser: "firefox" }),
    ).toBe("forward 2 pages in firefox");
    expect(executor.describe({ action: "history", direction: "back", browser: "any" })).toBe(
      "back in the browser",
    );
  });

  it("falls back to alt+Left / alt+Right when a non-browser window is focused", async () => {
    const { run, calls, browserCalls } = setup({
      focusedApp: "code",
      connected: ["firefox"],
    });
    await run("rule", { action: "history", direction: "back" });
    await run("rule", { action: "history", direction: "forward", count: 2 });
    expect(browserCalls).toEqual([]);
    expect(calls).toEqual(["key: alt+Left", "key: alt+Right alt+Right"]);
  });

  it("falls back to alt+Left / alt+Right when the focused browser is disconnected or fails", async () => {
    const disconnected = setup({ focusedApp: "firefox", connected: [] });
    await disconnected.run("rule", { action: "history", direction: "back", count: 2 });
    expect(disconnected.browserCalls).toEqual([]);
    expect(disconnected.calls).toEqual(["key: alt+Left alt+Left"]);

    const outdated = setup({
      focusedApp: "firefox",
      connected: ["firefox"],
      tabOverrides: {
        history: async () => {
          throw new Error("the voxwm extension in firefox is out of date");
        },
      },
    });
    await outdated.run("rule", { action: "history", direction: "forward" });
    expect(outdated.calls).toEqual(["key: alt+Right"]);
  });

  it("routes explicit browser/history commands to the extension even when another app is focused", async () => {
    const { run, calls, browserCalls } = setup({
      focusedApp: "kitty",
      connected: ["firefox"],
    });
    await run("rule", { action: "history", direction: "back", browser: "firefox" });
    await run("rule", { action: "history", direction: "forward", count: 2, browser: "any" });
    expect(browserCalls).toEqual(["tab: firefox back 1", "tab: firefox forward 2"]);
    expect(calls).toEqual([]);
  });

  it("fails without sending keys to another app when an explicit browser is unavailable or errors", async () => {
    const none = setup({ focusedApp: "kitty", connected: [] });
    await expect(
      none.run("rule", { action: "history", direction: "back", browser: "firefox" }),
    ).rejects.toThrow(/firefox is not connected/);
    await expect(
      none.run("rule", { action: "history", direction: "back", browser: "any" }),
    ).rejects.toThrow(/no browser is connected/);
    expect(none.calls).toEqual([]);

    const broken = setup({
      focusedApp: "kitty",
      connected: ["firefox"],
      tabOverrides: {
        history: async () => {
          throw new Error("no active tab");
        },
      },
    });
    await expect(
      broken.run("rule", { action: "history", direction: "back", browser: "firefox" }),
    ).rejects.toThrow(/no active tab/);
    expect(broken.calls).toEqual([]);
  });

  it("closes all tabs, matching tabs, or other tabs across browsers", async () => {
    const tabs = [
      {
        id: 1,
        windowId: 1,
        index: 0,
        title: "Miku - YouTube",
        url: "https://youtube.com/1",
        active: true,
        windowFocused: true,
        browser: "firefox" as const,
      },
      {
        id: 2,
        windowId: 1,
        index: 1,
        title: "GitHub",
        url: "https://github.com",
        active: false,
        windowFocused: true,
        browser: "firefox" as const,
      },
      {
        id: 3,
        windowId: 2,
        index: 0,
        title: "Jazz - YouTube",
        url: "https://youtube.com/2",
        active: true,
        windowFocused: false,
        browser: "chromium" as const,
      },
    ];
    const make = (focusedApp: string) => {
      const closed: number[] = [];
      const { desktop } = fakeDesktop([windowInfo({ app: focusedApp, focused: true })]);
      const base = fakeBrowser();
      const executor = new Executor({
        desktop,
        apps: fakeApps().apps,
        locator: { locate: async () => undefined },
        browser: {
          ...base.browser,
          tabs: {
            ...base.browser.tabs,
            connected: async () => ["firefox", "chromium"],
            tabs: async () => tabs,
            close: async (tab) => {
              closed.push(tab.id);
            },
          },
        },
        handlers: actionHandlers,
        policy: { ...policy, confirm: "never" },
        confirm: async () => true,
        notify: () => {},
      });
      return {
        closed,
        run: (step: Step) =>
          executor.execute(
            { steps: [step], origin: "rule", request: "test" },
            new AbortController().signal,
          ),
      };
    };

    // Focused Firefox: "close all tabs" closes only Firefox tabs.
    const ff = make("firefox");
    await ff.run({ action: "close_tab", scope: "all" });
    expect(ff.closed).toEqual([1, 2]);

    // Focused non-browser: "close all tabs" closes tabs across all connected browsers.
    const all = make("antigravity-app");
    await all.run({ action: "close_tab", scope: "all" });
    expect(all.closed).toEqual([1, 2, 3]);

    // Matching filter: "close all youtube tabs" closes every matching tab across browsers.
    const yt = make("firefox");
    await yt.run({ action: "close_tab", tab: "youtube", scope: "all" });
    expect(yt.closed).toEqual([1, 3]);

    // Other tabs: keeps the active tab in the focused browser.
    const other = make("firefox");
    await other.run({ action: "close_tab", scope: "other" });
    expect(other.closed).toEqual([2]);
  });

  it("focuses the target window before typing when type specifies window", async () => {
    const kitty = windowInfo({ id: 2, app: "kitty", workspace: "2", focused: false });
    const firefox = windowInfo({ id: 1, app: "firefox", workspace: "1", focused: true });
    const { desktop, calls } = fakeDesktop([firefox, kitty]);
    const executor = new Executor({
      desktop,
      apps: fakeApps().apps,
      locator: { locate: async () => undefined },
      browser: fakeBrowser().browser,
      handlers: actionHandlers,
      policy: { ...policy, confirm: "never" },
      confirm: async () => true,
      notify: () => {},
    });
    await executor.execute(
      {
        steps: [{ action: "type", text: "git status", submit: true, window: "kitty" }],
        origin: "planner",
        request: "run git status in kitty",
      },
      new AbortController().signal,
    );
    expect(calls).toEqual(["wm: [con_id=2] focus", "type: git status", "key: Return"]);
  });

  it("focuses the open browser window when open_url or web_search runs from another app", async () => {
    const firefox = windowInfo({ id: 10, app: "firefox", workspace: "1", focused: false });
    const kitty = windowInfo({ id: 20, app: "kitty", workspace: "2", focused: true });
    const { desktop, calls } = fakeDesktop([firefox, kitty]);
    const browser = fakeBrowser(undefined, {}, ["firefox"]);
    const executor = new Executor({
      desktop,
      apps: fakeApps().apps,
      locator: { locate: async () => undefined },
      browser: browser.browser,
      handlers: actionHandlers,
      policy: { ...policy, confirm: "never" },
      confirm: async () => true,
      notify: () => {},
    });
    await executor.execute(
      {
        steps: [
          { action: "open_url", url: "https://github.com", new_tab: true },
          { action: "web_search", query: "rust async" },
        ],
        origin: "rule",
        request: "open github and search",
      },
      new AbortController().signal,
    );
    expect(browser.calls).toEqual([
      "tab: firefox open https://github.com new",
      "tab: firefox search rust async",
    ]);
    expect(calls).toEqual(["wm: [con_id=10] focus", "wm: [con_id=10] focus"]);
  });

  it("never asks with confirm: never", async () => {
    const { desktop } = fakeDesktop([windowInfo({ app: "kitty", focused: true })]);
    const executor = new Executor({
      desktop,
      apps: fakeApps().apps,
      locator: { locate: async () => undefined },
      browser: fakeBrowser().browser,
      handlers: actionHandlers,
      policy: { ...policy, confirm: "never" },
      confirm: async () => {
        throw new Error("should not ask");
      },
      notify: () => {},
    });
    await executor.execute(
      { steps: [{ action: "key", combos: ["ctrl+q"] }], origin: "planner", request: "x" },
      new AbortController().signal,
    );
  });

  it("stops between steps when aborted", async () => {
    const { desktop, calls } = fakeDesktop();
    const controller = new AbortController();
    const executor = new Executor({
      desktop,
      apps: fakeApps().apps,
      locator: { locate: async () => undefined },
      browser: fakeBrowser().browser,
      handlers: actionHandlers,
      policy,
      confirm: async () => true,
      notify: () => {},
    });
    const run = executor.execute(
      {
        steps: [
          { action: "wait", ms: 200 },
          { action: "focus_workspace", workspace: 1 },
        ],
        origin: "rule",
        request: "x",
      },
      controller.signal,
    );
    setTimeout(() => controller.abort(), 20);
    await expect(run).rejects.toBeInstanceOf(Error);
    expect(calls).toEqual([]);
  });
});

describe("a browser that isn't connected yet", () => {
  function starting(opts: { open: boolean; connectAfter?: number }) {
    const windows = opts.open ? [windowInfo({ id: 5, app: "firefox", focused: true })] : [];
    const { desktop } = fakeDesktop(windows);
    const { apps, launched } = fakeApps(["Firefox"]);
    let polls = 0;
    const { browser, calls } = fakeBrowser(TABS, {}, [], {
      connected: async () => (++polls > (opts.connectAfter ?? Infinity) ? ["firefox"] : []),
    });
    const executor = new Executor({
      desktop,
      apps: { ...apps, find: (q) => apps.find(q === "browser" ? "Firefox" : q) },
      locator: { locate: async () => undefined },
      browser,
      handlers: actionHandlers,
      policy: { confirm: "never", terminals: [] } as never,
      confirm: async () => true,
      notify: () => {},
      launchWaitMs: 0,
      browserWaitMs: 400,
    });
    const search = () =>
      executor.execute(
        { steps: [{ action: "web_search", query: "beer" }], origin: "rule", request: "" },
        new AbortController().signal,
      );
    return { search, launched, calls };
  }

  it("opens one and searches once it connects", async () => {
    const { search, launched, calls } = starting({ open: false, connectAfter: 2 });
    await search();
    expect(launched).toEqual(["Firefox"]);
    expect(calls).toEqual(["tab: firefox search beer"]);
  });

  it("waits for one that was just opened, without opening another", async () => {
    const { search, launched, calls } = starting({ open: true, connectAfter: 2 });
    await search();
    expect(launched).toEqual([]);
    expect(calls).toEqual(["tab: firefox search beer"]);
  });

  it("says so when it never connects", async () => {
    await expect(starting({ open: true }).search()).rejects.toThrow(/no browser is connected/);
  });
});
