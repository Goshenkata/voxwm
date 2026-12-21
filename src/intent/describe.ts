/**
 * Plain-text pictures of the desktop: which windows sit where on each workspace. The planner
 * reads it to resolve "the window on the left"; "what's open" shows it to the user.
 */
import type { WindowInfo, WorkspaceInfo } from "../desktop/types.ts";
import type { DesktopSnapshot } from "./types.ts";

function third(position: number, start: number, size: number, labels: [string, string, string]) {
  if (size <= 0) return labels[1];
  const r = (position - start) / size;
  return r < 1 / 3 ? labels[0] : r > 2 / 3 ? labels[2] : labels[1];
}

/** "left", "top right", "full"… relative to the other windows on the same workspace. */
export function positionOf(window: WindowInfo, all: readonly WindowInfo[]): string {
  if (all.length <= 1) return "full";
  const left = Math.min(...all.map((w) => w.rect.x));
  const top = Math.min(...all.map((w) => w.rect.y));
  const width = Math.max(...all.map((w) => w.rect.x + w.rect.width)) - left;
  const height = Math.max(...all.map((w) => w.rect.y + w.rect.height)) - top;
  const cx = window.rect.x + window.rect.width / 2;
  const cy = window.rect.y + window.rect.height / 2;
  const horizontal =
    window.rect.width > width * 0.8 ? "" : third(cx, left, width, ["left", "", "right"]);
  const vertical =
    window.rect.height > height * 0.8 ? "" : third(cy, top, height, ["top", "", "bottom"]);
  return [vertical, horizontal].filter(Boolean).join(" ") || "middle";
}

/** "40% wide", "30% tall": its share of the space its workspace's tiled windows fill. */
export function sizeOf(window: WindowInfo, all: readonly WindowInfo[]): string[] {
  if (all.length <= 1) return [];
  const width =
    Math.max(...all.map((w) => w.rect.x + w.rect.width)) - Math.min(...all.map((w) => w.rect.x));
  const height =
    Math.max(...all.map((w) => w.rect.y + w.rect.height)) - Math.min(...all.map((w) => w.rect.y));
  const share = (part: number, whole: number) =>
    whole > 0 ? Math.round((part / whole) * 100) : 100;
  const wide = share(window.rect.width, width);
  const tall = share(window.rect.height, height);
  return [...(wide < 95 ? [`${wide}% wide`] : []), ...(tall < 95 ? [`${tall}% tall`] : [])];
}

/** Windows on one workspace, left to right, top to bottom. */
function windowsOn(workspace: string, windows: readonly WindowInfo[]): WindowInfo[] {
  return windows
    .filter((w) => w.workspace === workspace)
    .sort((a, b) => a.rect.x - b.rect.x || a.rect.y - b.rect.y);
}

function line(window: WindowInfo, siblings: readonly WindowInfo[]): string {
  const title = window.title.length > 50 ? `${window.title.slice(0, 49)}…` : window.title;
  const tags = [
    ...(window.floating
      ? ["floating"]
      : [positionOf(window, siblings), ...sizeOf(window, siblings)]),
    ...(window.container === "tabbed" || window.container === "stacked"
      ? [`in a ${window.container} group`]
      : []),
    ...(window.focused ? ["focused"] : []),
  ];
  return `${window.app}${title ? ` "${title}"` : ""} (${tags.join(", ")})`;
}

/** Extra lines under some windows (tabs, terminal output), keyed by window id. */
export type WindowDetails = ReadonlyMap<number, readonly string[]>;

function workspaceBlock(
  workspace: WorkspaceInfo,
  windows: readonly WindowInfo[],
  details: WindowDetails,
): string {
  const here = windowsOn(workspace.name, windows);
  // Positions are among the tiled windows; floating ones sit on top of them.
  const tiled = here.filter((w) => !w.floating);
  const head = `Workspace ${workspace.name}${workspace.focused ? " (current)" : ""}`;
  if (here.length === 0) return `${head}: empty`;
  const lines = here.flatMap((w) => [
    `  ${line(w, tiled)}`,
    ...(details.get(w.id) ?? []).map((detail) => `      ${detail}`),
  ]);
  return `${head}:\n${lines.join("\n")}`;
}

const order = (w: WorkspaceInfo) => (w.num < 0 ? Number.POSITIVE_INFINITY : w.num);

/** Concise one-line header stating the window the user is currently looking at. */
export function describeFocus(snapshot: DesktopSnapshot): string {
  const f = snapshot.focused;
  if (!f) {
    const ws = snapshot.workspaces.find((w) => w.focused)?.name;
    return ws
      ? `Currently looking at: empty Workspace ${ws} (no focused window)`
      : "Currently looking at: no focused window";
  }
  const title = f.title.length > 70 ? `${f.title.slice(0, 69)}…` : f.title;
  return `Currently looking at: ${f.app}${title ? ` "${title}"` : ""} on Workspace ${f.workspace}`;
}

/** Every workspace, the current one first, with any details under their windows. */
export function describeWindows(
  snapshot: DesktopSnapshot,
  details: WindowDetails = new Map(),
): string {
  const ordered = [...snapshot.workspaces].sort(
    // Named workspaces have num -1; they go after the numbered ones.
    (a, b) => Number(b.focused) - Number(a.focused) || order(a) - order(b),
  );
  return ordered.map((w) => workspaceBlock(w, snapshot.windows, details)).join("\n");
}
