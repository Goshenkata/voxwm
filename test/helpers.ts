import { formatCombo } from "../src/actions/keys.ts";
import type { AppCatalog, AppEntry } from "../src/apps/catalog.ts";
import { FuzzyTabMatcher } from "../src/browser/match.ts";
import {
  type BrowserName,
  type BrowserServices,
  type BrowserTab,
  type MediaControl,
  NO_MEDIA,
  NO_MEDIA_STATE,
  type PageControl,
  type TabSource,
} from "../src/browser/types.ts";
import type { Desktop, WindowInfo, WorkspaceInfo } from "../src/desktop/types.ts";
import type { DesktopSnapshot, ResolveContext } from "../src/intent/types.ts";
import { FuzzySessionMatcher, SessionRegistry } from "../src/sessions/registry.ts";
import type {
  AgentSession,
  SessionMatcher,
  SessionProvider,
  SessionServices,
} from "../src/sessions/types.ts";

export const rect = { x: 0, y: 0, width: 1920, height: 1200 };

export function windowInfo(partial: Partial<WindowInfo> & { app: string }): WindowInfo {
  return { id: 1, title: "", workspace: "1", focused: false, rect, ...partial };
}

export const WORKSPACES: WorkspaceInfo[] = [
  { num: 1, name: "1", focused: true, visible: true, output: "DP-4" },
  { num: 2, name: "2", focused: false, visible: false, output: "DP-4" },
  { num: -1, name: "music", focused: false, visible: false, output: "DP-4" },
];

/** A desktop that records every change as a line, with fixed windows. */
export function fakeDesktop(windows: WindowInfo[] = []) {
  const calls: string[] = [];
  const desktop: Desktop = {
    id: "fake",
    wm: {
      name: "i3",
      command: async (command) => void calls.push(`wm: ${command}`),
      windows: async () => windows,
      workspaces: async () => WORKSPACES,
      focusedOutput: async () => ({ name: "DP-4", rect }),
      variables: async () => ({ term: "kitty -1" }),
    },
    keyboard: {
      press: async (combos) => void calls.push(`key: ${combos.map(formatCombo).join(" ")}`),
      type: async (text) => void calls.push(`type: ${text}`),
      hold: async (combo) => void calls.push(`hold: ${formatCombo(combo)}`),
      release: async (combo) => void calls.push(`release: ${formatCombo(combo)}`),
    },
    pointer: {
      moveTo: async (p) => void calls.push(`move: ${p.x},${p.y}`),
      click: async (button, count) => void calls.push(`click: ${button} x${count}`),
      scroll: async (direction, amount) => void calls.push(`scroll: ${direction} x${amount}`),
    },
    screen: { capture: async () => Buffer.from("png") },
  };
  return { desktop, calls };
}

export function fakeApps(names: string[] = ["Firefox", "Chromium", "kitty"]) {
  const launched: string[] = [];
  const entries: AppEntry[] = names.map((name) => ({
    id: `${name.toLowerCase()}.desktop`,
    name,
    keywords: [],
    launch: { kind: "command", argv: [name.toLowerCase()] },
  }));
  const apps: AppCatalog = {
    find: (q) => entries.find((e) => e.name.toLowerCase() === q.toLowerCase().trim()),
    names: () => names,
    windowNames: (q) => (/^(?:the |my )?terminal$/.test(q) ? ["kitty"] : []),
    launch: (app) => void launched.push(app.name),
  };
  return { apps, launched };
}

export function tab(partial: Partial<BrowserTab> & { id: number; title: string }): BrowserTab {
  return {
    browser: "firefox",
    windowId: 1,
    index: partial.id - 1,
    url: "",
    active: false,
    windowFocused: true,
    ...partial,
  };
}

export const TABS: BrowserTab[] = [
  tab({ id: 1, title: "voxwm/README.md at main", url: "https://github.com/x/voxwm", active: true }),
  tab({ id: 2, title: "Inbox (3) - Gmail", url: "https://mail.google.com/mail/u/0/" }),
  tab({ id: 3, title: "Lo-fi beats - YouTube", url: "https://www.youtube.com/watch?v=1" }),
];

/** Browsers with fixed tabs that record what they are asked to do. */
export function fakeBrowser(
  tabs: BrowserTab[] = TABS,
  page: Partial<PageControl> = {},
  connected: BrowserName[] = ["firefox"],
  tabOverrides: Partial<TabSource> = {},
  media: Partial<MediaControl> = {},
) {
  const calls: string[] = [];
  const record = (line: string) => async () => void calls.push(line);
  const browser: BrowserServices = {
    matcher: new FuzzyTabMatcher(0.4),
    strictMatcher: new FuzzyTabMatcher(0.4),
    tabs: {
      tabs: async () => tabs,
      connected: async () => connected,
      activate: (t) => record(`tab: activate ${t.id}`)(),
      activateNumber: (b, n) => record(`tab: ${b} number ${n}`)(),
      close: (t) => record(`tab: close ${t.id}`)(),
      open: (b, url, newTab) => record(`tab: ${b} open ${url}${newTab ? " new" : ""}`)(),
      search: (b, q) => record(`tab: ${b} search ${q}`)(),
      history: async (b, direction, count) => {
        calls.push(`tab: ${b} ${direction} ${count}`);
        return count;
      },
      ...tabOverrides,
    },
    page: {
      handles: () => false,
      click: async () => false,
      elements: async () => [],
      act: async () => {},
      ...page,
    },
    media: {
      handles: () => false,
      state: async () => NO_MEDIA_STATE,
      command: async () => "no-media",
      keys: NO_MEDIA.keys,
      ...media,
    },
  };
  return { browser, calls };
}

export function agentSession(
  partial: Partial<AgentSession> & { id: string; title: string },
): AgentSession {
  return {
    provider: "claude-code",
    cwd: "/tmp/project",
    status: "idle",
    ...partial,
  };
}

export const SESSIONS: AgentSession[] = [
  agentSession({
    id: "sess-voice",
    title: "Open source Linux voice dictation",
    cwd: "/home/u/Projects/voxwm",
    status: "idle",
  }),
  agentSession({
    id: "sess-db",
    title: "Database schema migration",
    cwd: "/home/u/Projects/ledger",
    status: "busy",
  }),
];

/** Session registry with a fake provider that records focus calls. */
export function fakeSessions(
  items: readonly AgentSession[] = SESSIONS,
  options: {
    matcher?: SessionMatcher;
    providers?: readonly SessionProvider[];
  } = {},
) {
  const calls: string[] = [];
  const defaultProvider: SessionProvider = {
    id: "claude-code",
    kind: "claude session",
    aliases: ["claude", "claude code"],
    sessions: async () => items,
    focus: async (session) => void calls.push(`session: focus ${session.provider}/${session.id}`),
  };
  const sessions: SessionServices = new SessionRegistry(
    options.providers ?? [defaultProvider],
    options.matcher ?? new FuzzySessionMatcher(0.4),
  );
  return { sessions, calls };
}

export function resolveContext(
  windows: WindowInfo[] = [],
  apps = fakeApps().apps,
  browser = fakeBrowser().browser,
  sessions = fakeSessions().sessions,
): ResolveContext {
  const snapshot: DesktopSnapshot = {
    windows,
    workspaces: WORKSPACES,
    focused: windows.find((w) => w.focused),
  };
  return {
    snapshot: async () => snapshot,
    apps,
    browser,
    sessions,
    signal: new AbortController().signal,
  };
}
