/** Window-manager command strings. i3 and Sway share this syntax. */
import type { WindowOp } from "../actions/schema.ts";
import type { Direction } from "../core/types.ts";

/** Quotes a value for an i3 command, so names with spaces or quotes stay one argument. */
export function quote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function workspaceTarget(workspace: number | string): string {
  const asNumber = typeof workspace === "number" ? workspace : Number(workspace);
  return Number.isInteger(asNumber) && String(workspace).trim() !== ""
    ? `number ${asNumber}`
    : quote(String(workspace));
}

/** Prefixes a command with criteria so it acts on one window instead of the focused one. */
export function onWindow(id: number | undefined, command: string): string {
  return id === undefined ? command : `[con_id=${id}] ${command}`;
}

const WORKSPACE_STEPS = {
  next: "workspace next_on_output",
  previous: "workspace prev_on_output",
  back: "workspace back_and_forth",
} as const;

export const wmCommands = {
  workspaceStep: (to: keyof typeof WORKSPACE_STEPS) => WORKSPACE_STEPS[to],
  focusWorkspace: (workspace: number | string) => `workspace ${workspaceTarget(workspace)}`,
  moveToWorkspace: (workspace: number | string) =>
    `move container to workspace ${workspaceTarget(workspace)}`,
  focusDirection: (direction: Direction) => `focus ${direction}`,
  moveDirection: (direction: Direction) => `move ${direction}`,
  focusWindow: (id: number) => `[con_id=${id}] focus`,
  /** The split that makes the next window open on that side of the focused one. */
  splitFor: (place: "right" | "left" | "below" | "above") =>
    place === "right" || place === "left" ? "split horizontal" : "split vertical",
  resize: (change: "grow" | "shrink", dimension: "width" | "height", percent: number) =>
    `resize ${change} ${dimension} ${percent} px or ${percent} ppt`,
  resizeSet: (dimension: "width" | "height", percent: number) =>
    `resize set ${dimension} ${percent} ppt`,
  window: (op: WindowOp): string => WINDOW_OPS[op],
};

const WINDOW_OPS: Readonly<Record<WindowOp, string>> = {
  fullscreen: "fullscreen toggle",
  floating: "floating toggle",
  sticky: "sticky toggle",
  close: "kill",
  split_horizontal: "split horizontal",
  split_vertical: "split vertical",
  layout_tabbed: "layout tabbed",
  layout_stacking: "layout stacking",
  layout_split: "layout toggle split",
  scratchpad_hide: "move scratchpad",
  scratchpad_show: "scratchpad show",
};
