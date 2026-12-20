/**
 * i3 and Sway speak the same IPC protocol, through i3-msg and swaymsg, so one class serves both.
 * The only difference in their replies: Wayland windows name their app in `app_id`, X11 windows
 * in `window_properties.class`.
 */
import { z } from "zod";
import { parseWmVariables } from "../apps/roles.ts";
import type { Rect } from "../core/types.ts";
import { run } from "../util/process.ts";
import type { OutputInfo, WindowInfo, WindowManager, WorkspaceInfo } from "./types.ts";

const RectSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});

const ConfigReply = z.object({ config: z.string() });
const CommandReply = z.array(z.object({ success: z.boolean(), error: z.string().optional() }));

const WorkspaceReply = z.array(
  z.object({
    num: z.number(),
    name: z.string(),
    focused: z.boolean(),
    visible: z.boolean(),
    output: z.string(),
  }),
);

const OutputReply = z.array(z.object({ name: z.string(), active: z.boolean(), rect: RectSchema }));

interface TreeNode {
  id: number;
  type: string;
  name?: string | null;
  layout?: string | null;
  focused?: boolean;
  rect: Rect;
  app_id?: string | null;
  pid?: number | null;
  window?: number | null;
  window_properties?: { class?: string; instance?: string } | null;
  nodes?: TreeNode[];
  floating_nodes?: TreeNode[];
}

const TreeSchema: z.ZodType<TreeNode> = z.lazy(() =>
  z.object({
    id: z.number(),
    type: z.string(),
    name: z.string().nullish(),
    layout: z.string().nullish(),
    focused: z.boolean().optional(),
    rect: RectSchema,
    app_id: z.string().nullish(),
    pid: z.number().nullish(),
    window: z.number().nullish(),
    window_properties: z
      .object({ class: z.string().optional(), instance: z.string().optional() })
      .nullish(),
    nodes: z.array(TreeSchema).optional(),
    floating_nodes: z.array(TreeSchema).optional(),
  }),
);

function appOf(node: TreeNode): string | undefined {
  return node.app_id ?? node.window_properties?.class ?? node.window_properties?.instance;
}

/** Collects the leaf windows of a layout tree, with the workspace each one is on. */
export function windowsFromTree(root: TreeNode): WindowInfo[] {
  const found: WindowInfo[] = [];
  const visit = (node: TreeNode, workspace: string, container: string, floating: boolean) => {
    const here = node.type === "workspace" ? (node.name ?? workspace) : workspace;
    const app = appOf(node);
    const isLeaf = (node.nodes ?? []).length === 0 && (node.floating_nodes ?? []).length === 0;
    // Windows outside any workspace are bars and docks, not apps.
    if (isLeaf && app !== undefined && here !== "" && here !== "__i3_scratch") {
      found.push({
        id: node.id,
        app,
        title: node.name ?? "",
        workspace: here,
        focused: node.focused === true,
        rect: node.rect,
        ...(container ? { container } : {}),
        ...(floating ? { floating } : {}),
        ...(typeof node.pid === "number" && node.pid > 0 ? { pid: node.pid } : {}),
      });
    }
    const layout = node.layout && node.layout !== "output" ? node.layout : container;
    for (const child of node.nodes ?? []) visit(child, here, layout, floating);
    for (const child of node.floating_nodes ?? []) visit(child, here, layout, true);
  };
  visit(root, "", "", false);
  return found;
}

export class I3CompatibleWindowManager implements WindowManager {
  readonly name: string;
  private readonly msg: string;

  /** @param msg the IPC client: i3-msg or swaymsg */
  constructor(name: string, msg: string) {
    this.name = name;
    this.msg = msg;
  }

  private async query<T>(type: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    const out = await run(this.msg, ["-t", type], signal ? { signal } : {});
    return schema.parse(JSON.parse(out.toString()));
  }

  async command(command: string, signal?: AbortSignal): Promise<void> {
    const out = await run(this.msg, [command], signal ? { signal } : {});
    const failed = CommandReply.parse(JSON.parse(out.toString())).find((r) => !r.success);
    if (failed) throw new Error(`${this.name} refused "${command}": ${failed.error ?? "unknown"}`);
  }

  async variables(signal?: AbortSignal): Promise<Readonly<Record<string, string>>> {
    const { config } = await this.query("get_config", ConfigReply, signal);
    return parseWmVariables(config);
  }

  async windows(signal?: AbortSignal): Promise<WindowInfo[]> {
    return windowsFromTree(await this.query("get_tree", TreeSchema, signal));
  }

  async workspaces(signal?: AbortSignal): Promise<WorkspaceInfo[]> {
    return this.query("get_workspaces", WorkspaceReply, signal);
  }

  async focusedOutput(signal?: AbortSignal): Promise<OutputInfo> {
    const [workspaces, outputs] = await Promise.all([
      this.workspaces(signal),
      this.query("get_outputs", OutputReply, signal),
    ]);
    const name = workspaces.find((w) => w.focused)?.output;
    const output = outputs.find((o) => o.name === name) ?? outputs.find((o) => o.active);
    if (!output) throw new Error(`${this.name} reports no active output`);
    return { name: output.name, rect: output.rect };
  }
}
