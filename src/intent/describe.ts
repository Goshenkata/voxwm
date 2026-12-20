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

/** Windows on one workspace, left to right, top to bottom. */
function windowsOn(workspace: string, windows: readonly WindowInfo[]): WindowInfo[] {
  return windows
    .filter((w) => w.workspace === workspace)
    .sort((a, b) => a.rect.x - b.rect.x || a.rect.y - b.rect.y);
}

function line(window: WindowInfo, siblings: readonly WindowInfo[]): string {
  const title = window.title.length > 50 ? `${window.title.slice(0, 49)}…` : window.title;
  const tags = [positionOf(window, siblings), ...(window.focused ? ["focused"] : [])];
  return `${window.app}${title ? ` "${title}"` : ""} (${tags.join(", ")})`;
}

function workspaceBlock(workspace: WorkspaceInfo, windows: readonly WindowInfo[]): string {
  const here = windowsOn(workspace.name, windows);
  const head = `Workspace ${workspace.name}${workspace.focused ? " (current)" : ""}`;
  return here.length === 0
    ? `${head}: empty`
    : `${head}:\n${here.map((w) => `  ${line(w, here)}`).join("\n")}`;
}

const order = (w: WorkspaceInfo) => (w.num < 0 ? Number.POSITIVE_INFINITY : w.num);

/** Every workspace, the current one first. */
export function describeWindows(snapshot: DesktopSnapshot): string {
  const ordered = [...snapshot.workspaces].sort(
    // Named workspaces have num -1; they go after the numbered ones.
    (a, b) => Number(b.focused) - Number(a.focused) || order(a) - order(b),
  );
  return ordered.map((w) => workspaceBlock(w, snapshot.windows)).join("\n");
}
