/**
 * What each action does, how it reads on the bar, and when it needs a confirmation. The mapped
 * type makes the compiler reject a StepSchema action without a handler here.
 */
import type { AppCatalog } from "../apps/catalog.ts";
import {
  findTab,
  focusTabWindow,
  historyRoute,
  normalizeUrl,
  pickBrowser,
  waitForBrowser,
} from "../browser/actions.ts";
import {
  type BrowserName,
  type BrowserServices,
  browserOfApp,
  type HistoryDirection,
  MediaError,
  type MediaOp,
  type PageAction,
  StaleRefError,
} from "../browser/types.ts";
import { CancelledError } from "../core/types.ts";
import type { Desktop, WindowInfo } from "../desktop/types.ts";
import { onWindow, wmCommands } from "../desktop/wm-commands.ts";
import type { EditorServices } from "../integrations/vscode.ts";
import { describeWindows } from "../intent/describe.ts";
import { lazySnapshot } from "../intent/router.ts";
import type { DesktopSnapshot } from "../intent/types.ts";
import { findAppWindow } from "../intent/windows.ts";
import type { SessionServices } from "../sessions/types.ts";
import { launchDetached } from "../util/process.ts";
import type { ElementLocator } from "../vision/locator.ts";
import { formatCombo, type KeyCombo, parseCombo } from "./keys.ts";
import type { ActionName, PlanOrigin, Step, StepOf } from "./schema.ts";

export type Risk = "safe" | "confirm";

export interface RiskContext {
  readonly origin: PlanOrigin;
  readonly focused: WindowInfo | undefined;
  isTerminal(app: string): boolean;
}

export interface ActionContext {
  readonly desktop: Desktop;
  readonly apps: AppCatalog;
  readonly locator: ElementLocator;
  readonly browser: BrowserServices;
  readonly sessions: SessionServices;
  readonly editors: EditorServices;
  readonly signal: AbortSignal;
  snapshot(): Promise<DesktopSnapshot>;
  /** Asks the user if this step needs confirmation; throws CancelledError when declined. */
  gate(question?: string): Promise<void>;
  /** Shows the user a longer text (a desktop notification). */
  notify(title: string, body: string): void;
  /** How long launch waits for the new window. */
  readonly launchWaitMs: number;
  /** How long a tab action waits for a browser that is starting to connect. */
  readonly browserWaitMs: number;
}

export interface ActionHandler<S extends Step> {
  describe(step: S): string;
  risk(step: S, context: RiskContext): Risk;
  run(step: S, context: ActionContext): Promise<void>;
  /** The handler calls `gate` itself, at the moment the user can judge the step. */
  readonly gatesItself?: boolean;
}

export type ActionHandlers = { readonly [A in ActionName]: ActionHandler<StepOf<A>> };

const safe = (): Risk => "safe";

/** Shortcuts that close, quit or delete things, normalised so modifier order never matters. */
const DESTRUCTIVE_COMBOS = new Set(
  [
    "Delete",
    "shift+Delete",
    "ctrl+w",
    "ctrl+q",
    "ctrl+shift+w",
    "ctrl+shift+q",
    "alt+F4",
    "super+shift+q",
    "super+shift+e",
    "ctrl+alt+Delete",
    "ctrl+alt+BackSpace",
  ].flatMap((text) => {
    const combo = parseCombo(text);
    return combo ? [formatCombo(combo)] : [];
  }),
);

/** How long a player gets to react to a key press or an unmute before its state is read again. */
const MEDIA_SETTLE_MS = 600;

const isEnter = (combo: KeyCombo) => combo.modifiers.length === 0 && combo.key === "Return";

/** Back and forward outside the extension: browsers, file managers and most editors. */
const HISTORY_KEYS: Readonly<Record<HistoryDirection, KeyCombo>> = {
  back: { modifiers: ["alt"], key: "Left" },
  forward: { modifiers: ["alt"], key: "Right" },
};

/** What the media action presses when no page has media to act on: the system media keys. */
const SYSTEM_MEDIA_KEYS: Readonly<Record<Exclude<MediaOp, "seek">, string>> = {
  play: "XF86AudioPlay",
  pause: "XF86AudioPause",
  toggle: "XF86AudioPlay",
  next: "XF86AudioNext",
  previous: "XF86AudioPrev",
  mute: "XF86AudioMute",
  unmute: "XF86AudioMute",
};
const inTerminal = (context: RiskContext) =>
  context.focused !== undefined && context.isTerminal(context.focused.app);

function parsed(combos: readonly string[]): KeyCombo[] {
  return combos.map((text) => {
    const combo = parseCombo(text);
    if (!combo) throw new Error(`not a key combo: ${text}`);
    return combo;
  });
}

/**
 * The window a step names, or undefined for the focused one. When a name is given, prefers the
 * focused window among equal matches: "close firefox" means the firefox in front.
 */
async function targetId(query: string | undefined, c: ActionContext): Promise<number | undefined> {
  if (query === undefined) return undefined;
  const window = findAppWindow(query, (await c.snapshot()).windows, c.apps, {
    preferFocused: true,
  });
  if (!window) throw new Error(`no open window matches "${query}"`);
  return window.id;
}

/** The window of a connected browser to focus when opening a tab or search from another app. */
function findBrowserWindow(name: BrowserName, snapshot: DesktopSnapshot): WindowInfo | undefined {
  const matches = snapshot.windows.filter((w) => browserOfApp(w.app) === name);
  const current = snapshot.focused?.workspace;
  return matches.find((w) => w.workspace === current) ?? matches[0];
}

/**
 * The browser for a tab action, and the desktop with it open. With none open, opens the default
 * one; one that is still starting is waited for. No `name` when none connects (no extension).
 */
async function readyBrowser(
  c: ActionContext,
): Promise<{ name: BrowserName | undefined; snapshot: DesktopSnapshot }> {
  const snapshot = await c.snapshot();
  const connected = await pickBrowser(c.browser, snapshot, c.signal);
  if (connected) return { name: connected, snapshot };
  if (!snapshot.windows.some((w) => browserOfApp(w.app))) {
    const app = c.apps.find("browser");
    if (!app || !browserOfApp(app.desktopId ?? app.id)) return { name: undefined, snapshot };
    await actionHandlers.launch.run({ action: "launch", app: app.name }, c);
  }
  // The step's snapshot was taken before the browser opened.
  const now = () => lazySnapshot(c.desktop.wm, c.signal)();
  const name = await waitForBrowser(c.browser, now, c.browserWaitMs, c.signal);
  return { name, snapshot: await now() };
}

/** The browser in front, if its page can be controlled; page elements by number need it. */
async function pageBrowser(c: ActionContext): Promise<BrowserName> {
  const focused = (await c.snapshot()).focused;
  const browser = focused && browserOfApp(focused.app);
  if (!browser || !c.browser.page.handles(browser))
    throw new Error("page elements can only be used while a controllable browser page is in front");
  return browser;
}

/** Acts on a numbered page element of the focused browser. */
async function actOnPage(c: ActionContext, action: PageAction): Promise<void> {
  await c.browser.page.act(await pageBrowser(c), action, c.signal);
}

const windowLabel = (query: string | undefined) => query ?? "window";

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new CancelledError());
      },
      { once: true },
    );
  });
}

/** How long launch waits for the new window before moving on without it. */
export const LAUNCH_WAIT_MS = 5_000;
/** How long a starting browser may take to connect its extension. */
export const BROWSER_WAIT_MS = 8_000;
const LAUNCH_POLL_MS = 100;

/** Waits for a window that isn't in `before`; undefined if none appears in time. */
async function newWindow(
  c: ActionContext,
  before: ReadonlySet<number>,
  timeoutMs: number,
): Promise<WindowInfo | undefined> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    await sleep(LAUNCH_POLL_MS, c.signal);
    const windows = await c.desktop.wm.windows(c.signal);
    const fresh = windows.filter((w) => !before.has(w.id));
    if (fresh.length) return fresh.find((w) => w.focused) ?? fresh[0];
  }
  return undefined;
}

export const actionHandlers: ActionHandlers = {
  focus_workspace: {
    describe: (s) => `workspace ${s.workspace}`,
    risk: safe,
    run: (s, c) => c.desktop.wm.command(wmCommands.focusWorkspace(s.workspace), c.signal),
  },

  workspace_step: {
    describe: (s) => `${s.to} workspace`,
    risk: safe,
    run: (s, c) => c.desktop.wm.command(wmCommands.workspaceStep(s.to), c.signal),
  },

  move_to_workspace: {
    describe: (s) => `move ${windowLabel(s.window)} to workspace ${s.workspace}`,
    risk: safe,
    run: async (s, c) => {
      const id = await targetId(s.window, c);
      await c.desktop.wm.command(onWindow(id, wmCommands.moveToWorkspace(s.workspace)), c.signal);
      if (s.follow) await c.desktop.wm.command(wmCommands.focusWorkspace(s.workspace), c.signal);
    },
  },

  focus_direction: {
    describe: (s) => `focus ${s.direction}`,
    risk: safe,
    run: (s, c) => c.desktop.wm.command(wmCommands.focusDirection(s.direction), c.signal),
  },

  focus_window: {
    describe: (s) => `focus ${s.query}`,
    risk: safe,
    run: async (s, c) => {
      const window = findAppWindow(s.query, (await c.snapshot()).windows, c.apps);
      if (!window) throw new Error(`no open window matches "${s.query}"`);
      await c.desktop.wm.command(wmCommands.focusWindow(window.id), c.signal);
    },
  },

  move_window: {
    describe: (s) => `move ${windowLabel(s.window)} ${s.direction}`,
    risk: safe,
    run: async (s, c) => {
      const id = await targetId(s.window, c);
      await c.desktop.wm.command(onWindow(id, wmCommands.moveDirection(s.direction)), c.signal);
    },
  },

  window: {
    describe: (s) => `${s.op.replace(/_/g, " ")}${s.window ? ` ${s.window}` : ""}`,
    risk: safe,
    run: async (s, c) => {
      const id = await targetId(s.window, c);
      await c.desktop.wm.command(onWindow(id, wmCommands.window(s.op)), c.signal);
    },
  },

  resize: {
    describe: (s) =>
      s.change === "set"
        ? `make ${windowLabel(s.window)} ${s.amount ?? 50}% ${s.dimension === "height" ? "tall" : "wide"}`
        : `${s.change === "grow" ? "enlarge" : "shrink"} ${windowLabel(s.window)}${s.dimension === "size" ? "" : ` ${s.dimension}`}`,
    risk: safe,
    run: async (s, c) => {
      const id = await targetId(s.window, c);
      const windows = (await c.snapshot()).windows;
      const window = windows.find((w) => (id === undefined ? w.focused : w.id === id));
      // In a stacked (top/bottom) split "bigger" means taller; otherwise wider.
      const dimension =
        s.dimension === "size"
          ? window?.container === "splitv"
            ? "height"
            : "width"
          : s.dimension;
      const command =
        s.change === "set"
          ? wmCommands.resizeSet(dimension, s.amount ?? 50)
          : wmCommands.resize(s.change, dimension, s.amount ?? 10);
      await c.desktop.wm.command(onWindow(id, command), c.signal);
    },
  },

  launch: {
    describe: (s) => `open ${s.app}${s.place ? ` (${s.place})` : ""}`,
    risk: safe,
    run: async (s, c) => {
      const app = c.apps.find(s.app);
      if (!app) throw new Error(`no installed app called "${s.app}"`);
      const before = new Set((await c.desktop.wm.windows(c.signal)).map((w) => w.id));
      // The new window opens next to the focused one, in the direction of its split.
      if (s.place) await c.desktop.wm.command(wmCommands.splitFor(s.place), c.signal);
      c.apps.launch(app);
      const window = await newWindow(c, before, c.launchWaitMs);
      if (!window) return; // it may have reused a window; carry on
      await c.desktop.wm.command(wmCommands.focusWindow(window.id), c.signal);
      if (s.place === "left" || s.place === "above")
        await c.desktop.wm.command(
          wmCommands.moveDirection(s.place === "left" ? "left" : "up"),
          c.signal,
        );
    },
  },

  key: {
    describe: (s) => `press ${s.combos.join(" ")}${s.ref === undefined ? "" : ` on [${s.ref}]`}`,
    risk: (s, context) => {
      const combos = parsed(s.combos);
      if (
        context.origin === "planner" &&
        combos.some((k) => DESTRUCTIVE_COMBOS.has(formatCombo(k)) || isEnter(k))
      )
        return "confirm";
      if (context.origin !== "macro" && inTerminal(context) && combos.some(isEnter))
        return "confirm";
      return "safe";
    },
    run: async (s, c) => {
      const combos = parsed(s.combos);
      if (s.ref !== undefined) await actOnPage(c, { kind: "focus", ref: s.ref });
      await c.desktop.keyboard.press(combos, c.signal);
    },
  },

  type: {
    describe: (s) =>
      `type "${s.text.length > 40 ? `${s.text.slice(0, 40)}…` : s.text}"${s.ref === undefined ? "" : ` into [${s.ref}]`}${s.window ? ` in ${s.window}` : ""}${s.submit ? " + Enter" : ""}`,
    risk: (s, context) =>
      s.submit && (context.origin === "planner" || inTerminal(context)) ? "confirm" : "safe",
    run: async (s, c) => {
      if (s.window !== undefined) {
        const id = await targetId(s.window, c);
        if (id !== undefined) {
          const focused = (await c.snapshot()).focused;
          if (focused?.id !== id) {
            await c.desktop.wm.command(wmCommands.focusWindow(id), c.signal);
          }
        }
      }
      if (s.ref !== undefined) await actOnPage(c, { kind: "fill", ref: s.ref, text: s.text });
      else await c.desktop.keyboard.type(s.text, c.signal);
      if (s.submit) await c.desktop.keyboard.press([{ modifiers: [], key: "Return" }], c.signal);
    },
  },

  scroll: {
    describe: (s) => `scroll ${s.direction}${s.ref === undefined ? "" : ` in [${s.ref}]`}`,
    risk: safe,
    run: (s, c) =>
      s.ref === undefined
        ? c.desktop.pointer.scroll(s.direction, s.amount ?? 5, c.signal)
        : actOnPage(c, {
            kind: "scroll",
            ref: s.ref,
            direction: s.direction,
            amount: s.amount ?? 5,
          }),
  },

  click: {
    describe: (s) =>
      `${s.double ? "double-click" : "click"} ${s.ref === undefined ? s.target : `[${s.ref}]`}`,
    risk: (_s, context) => (context.origin === "planner" ? "confirm" : "safe"),
    gatesItself: true,
    run: async (s, c) => {
      const focused = (await c.snapshot()).focused;
      const browser = focused && browserOfApp(focused.app);
      const pageReady = browser && c.browser.page.handles(browser);
      if (s.ref !== undefined) {
        // A numbered element of the page view. A stale number falls back to the name, if given.
        if (!pageReady) throw new Error("page elements need a controllable browser page in front");
        await c.gate(`click [${s.ref}]?`);
        try {
          await c.browser.page.act(browser, { kind: "click", ref: s.ref }, c.signal);
          return;
        } catch (error) {
          if (!(error instanceof StaleRefError) || s.target === undefined) throw error;
        }
      }
      const target = s.target ?? "";
      let gated = s.ref !== undefined;
      if (pageReady && !s.double && !s.button) {
        // Page control: find the element by its name, no screenshot needed.
        if (!gated) {
          await c.gate(`click "${target}"?`);
          gated = true;
        }
        if (await c.browser.page.click(browser, target, c.signal)) return;
      }
      const point = await c.locator.locate(target, c.signal);
      if (!point) throw new Error(`couldn't find "${target}" on screen`);
      // Move first, so the user sees where the click would land before confirming it.
      await c.desktop.pointer.moveTo(point, c.signal);
      if (!gated) await c.gate(`click ${target} here?`);
      await c.desktop.pointer.click(s.button ?? "left", s.double ? 2 : 1, c.signal);
    },
  },

  select: {
    describe: (s) => `select "${s.option}" in [${s.ref}]`,
    risk: safe,
    run: (s, c) => actOnPage(c, { kind: "select", ref: s.ref, option: s.option }),
  },

  show_windows: {
    describe: () => "show open windows",
    risk: safe,
    run: async (_s, c) => c.notify("Open windows", describeWindows(await c.snapshot())),
  },

  switch_tab: {
    describe: (s) => (s.number ? `tab ${s.number}` : `tab "${s.tab}"`),
    risk: safe,
    run: async (s, c) => {
      if (s.number !== undefined) {
        const name = await pickBrowser(c.browser, await c.snapshot(), c.signal);
        if (!name) throw new Error("no browser is connected to voxwm");
        await c.browser.tabs.activateNumber(name, s.number, c.signal);
        return;
      }
      const tab = await findTab(c.browser, s.tab ?? "", c.signal);
      await c.browser.tabs.activate(tab, c.signal);
      await focusTabWindow(tab, c.desktop, c.signal);
    },
  },

  close_tab: {
    describe: (s) => {
      const scope = s.scope ?? "one";
      const inBrowser = s.browser ? ` in ${s.browser}` : "";
      if (scope === "other") return `close other tabs${inBrowser}`;
      if (scope === "all") {
        return s.tab ? `close all "${s.tab}" tabs${inBrowser}` : `close all tabs${inBrowser}`;
      }
      return `close tab "${s.tab ?? ""}"`;
    },
    risk: safe,
    run: async (s, c) => {
      const scope = s.scope ?? "one";
      if (scope === "one") {
        const tab = await findTab(c.browser, s.tab ?? "", c.signal, { strict: true });
        await c.browser.tabs.close(tab, c.signal);
        return;
      }
      const allTabs = await c.browser.tabs.tabs(c.signal);
      if (allTabs.length === 0) throw new Error("no browser is connected to voxwm");
      let targets = allTabs;
      if (s.browser) {
        targets = targets.filter((t) => t.browser === s.browser);
      } else if (scope === "other") {
        const picked = await pickBrowser(c.browser, await c.snapshot(), c.signal);
        if (picked) targets = targets.filter((t) => t.browser === picked);
      } else if (!s.tab) {
        const focused = (await c.snapshot()).focused;
        const focusedBrowser = focused && browserOfApp(focused.app);
        if (focusedBrowser && targets.some((t) => t.browser === focusedBrowser)) {
          targets = targets.filter((t) => t.browser === focusedBrowser);
        }
      }
      if (scope === "other") {
        targets = targets.filter((t) => !t.active);
      }
      if (s.tab) {
        const tokens = s.tab
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .filter(Boolean);
        targets = targets.filter((t) => {
          const hay = `${t.title} ${t.url}`.toLowerCase();
          return tokens.every((tok) => hay.includes(tok));
        });
      }
      if (targets.length === 0) {
        throw new Error(s.tab ? `no tabs match "${s.tab}"` : "no tabs to close");
      }
      for (const tab of targets) {
        await c.browser.tabs.close(tab, c.signal);
      }
    },
  },

  switch_session: {
    describe: (s) => `session "${s.session}"${s.app ? ` (${s.app})` : ""}`,
    risk: safe,
    run: async (s, c) => {
      const windows = (await c.snapshot()).windows;
      await c.sessions.switchTo(
        { query: s.session, app: s.app },
        { desktop: c.desktop, windows, signal: c.signal, notify: c.notify },
      );
    },
  },

  open_file: {
    describe: (s) => `open ${s.file}${s.line ? ` at line ${s.line}` : ""}`,
    risk: safe,
    run: async (s, c) => {
      const { windows, focused } = await c.snapshot();
      await c.editors.openFile(s.file, s.line, { windows, focused, signal: c.signal });
    },
  },

  go_to_line: {
    describe: (s) => `go to line ${s.line}`,
    risk: safe,
    run: async (s, c) => {
      const { windows, focused } = await c.snapshot();
      await c.editors.goToLine(s.line, { windows, focused, signal: c.signal });
    },
  },

  go_to_symbol: {
    describe: (s) => `go to symbol ${s.symbol}`,
    risk: safe,
    run: async (s, c) => {
      const { windows, focused } = await c.snapshot();
      await c.editors.goToSymbol(s.symbol, { windows, focused, signal: c.signal });
    },
  },

  open_url: {
    describe: (s) => `open ${s.url}`,
    risk: safe,
    run: async (s, c) => {
      const url = normalizeUrl(s.url);
      if (!/^https?:\/\//i.test(url)) throw new Error(`not a web address: ${s.url}`);
      const { name, snapshot } = await readyBrowser(c);
      if (!name) {
        launchDetached("xdg-open", [url]); // no extension: the default browser
        return;
      }
      const inBrowser =
        snapshot.focused !== undefined && browserOfApp(snapshot.focused.app) === name;
      await c.browser.tabs.open(name, url, s.new_tab ?? !inBrowser, c.signal);
      if (!inBrowser) {
        const win = findBrowserWindow(name, snapshot);
        if (win) await c.desktop.wm.command(wmCommands.focusWindow(win.id), c.signal);
      }
    },
  },

  web_search: {
    describe: (s) => `search "${s.query}"`,
    risk: safe,
    run: async (s, c) => {
      const { name, snapshot } = await readyBrowser(c);
      if (!name) throw new Error("no browser is connected to voxwm");
      const inBrowser =
        snapshot.focused !== undefined && browserOfApp(snapshot.focused.app) === name;
      await c.browser.tabs.search(name, s.query, c.signal);
      if (!inBrowser) {
        const win = findBrowserWindow(name, snapshot);
        if (win) await c.desktop.wm.command(wmCommands.focusWindow(win.id), c.signal);
      }
    },
  },

  history: {
    describe: (s) =>
      `${s.direction}${(s.count ?? 1) > 1 ? ` ${s.count} pages` : ""}${s.browser ? ` in ${s.browser === "any" ? "the browser" : s.browser}` : ""}`,
    risk: safe,
    run: async (s, c) => {
      const count = s.count ?? 1;
      const route = await historyRoute(c.browser, s.browser, await c.snapshot(), c.signal);
      if (route.via === "extension") {
        try {
          await c.browser.tabs.history(route.browser, s.direction, count, c.signal);
          return;
        } catch (error) {
          // The browser is in front, so its own keys do the same (e.g. an older extension).
          if (c.signal.aborted || !route.keysIfFails) throw error;
        }
      }
      const key = HISTORY_KEYS[s.direction];
      await c.desktop.keyboard.press(
        Array.from({ length: count }, () => key),
        c.signal,
      );
    },
  },

  media: {
    describe: (s) =>
      s.op === "seek" ? `seek ${(s.seconds ?? 0) > 0 ? "+" : ""}${s.seconds ?? 0} s` : s.op,
    risk: safe,
    run: async (s, c) => {
      if (s.op === "seek" && !s.seconds) throw new Error("seek needs a number of seconds");
      const focused = (await c.snapshot()).focused;
      const name = focused && browserOfApp(focused.app);
      if (name && c.browser.media.handles(name)) {
        const media = c.browser.media;
        /** Presses the player's play key, a real key press the browser lets start media. */
        const playByKey = async (refusal: MediaError) => {
          await c.desktop.keyboard.press([media.keys.toggle], c.signal);
          await sleep(MEDIA_SETTLE_MS, c.signal);
          if ((await media.state(name, c.signal)).status !== "playing") throw refusal;
        };
        try {
          // Unmuting a video the browser let play only because it was muted pauses it (Firefox).
          const before = s.op === "unmute" ? await media.state(name, c.signal) : undefined;
          const outcome = await media.command(name, s.op, s.seconds, c.signal);
          if (outcome === "done" && before?.status === "playing") {
            await sleep(MEDIA_SETTLE_MS, c.signal);
            if ((await media.state(name, c.signal)).status === "paused")
              await playByKey(
                new MediaError("unmuting paused the video, and its play key didn't resume it"),
              );
          }
          if (outcome === "done") return;
          if (outcome === "no-handler" && (s.op === "next" || s.op === "previous")) {
            // The page's own player keys (YouTube's Shift+N), since it set no media session handler.
            await c.desktop.keyboard.press([c.browser.media.keys[s.op]], c.signal);
            return;
          }
        } catch (error) {
          if (c.signal.aborted) throw error;
          // Blocked autoplay: try the player's own key; if that doesn't start it, the refusal stands.
          if (error instanceof MediaError && (s.op === "play" || s.op === "toggle"))
            return await playByKey(error);
          // Other refusals are the answer; an unreachable page falls back to the system keys.
          if (error instanceof MediaError) throw error;
        }
      }
      if (s.op === "seek") throw new Error("there is no video or audio to seek in");
      await c.desktop.keyboard.press([{ modifiers: [], key: SYSTEM_MEDIA_KEYS[s.op] }], c.signal);
    },
  },

  look: {
    describe: () => "look at screen",
    risk: safe,
    run: async () => {},
  },

  wait: {
    describe: (s) => `wait ${s.ms} ms`,
    risk: safe,
    run: (s, c) => sleep(s.ms, c.signal),
  },
};
