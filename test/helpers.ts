import { formatCombo } from "../src/actions/keys.ts";
import type { AppCatalog, AppEntry } from "../src/apps/catalog.ts";
import type { Desktop, WindowInfo, WorkspaceInfo } from "../src/desktop/types.ts";
import type { DesktopSnapshot, ResolveContext } from "../src/intent/types.ts";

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
    },
    keyboard: {
      press: async (combos) => void calls.push(`key: ${combos.map(formatCombo).join(" ")}`),
      type: async (text) => void calls.push(`type: ${text}`),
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
    launch: (app) => void launched.push(app.name),
  };
  return { apps, launched };
}

export function resolveContext(windows: WindowInfo[] = [], apps = fakeApps().apps): ResolveContext {
  const snapshot: DesktopSnapshot = {
    windows,
    workspaces: WORKSPACES,
    focused: windows.find((w) => w.focused),
  };
  return { snapshot: async () => snapshot, apps, signal: new AbortController().signal };
}
