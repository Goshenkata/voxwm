/**
 * Every action voxwm can take, as one zod schema each. The same schemas validate planner output,
 * user macros in the config, and give the planner its JSON schema. To add an action: add its
 * schema here, list it in StepSchema, and add its handler in handlers.ts (the compiler insists).
 */
import { z } from "zod";
import {
  BROWSER_NAMES,
  HISTORY_DIRECTIONS,
  MAX_HISTORY_STEPS,
  MAX_SEEK_SECONDS,
  MEDIA_OPS,
} from "../browser/types.ts";
import { DIRECTIONS, MOUSE_BUTTONS } from "../core/types.ts";
import { CANONICAL_COMBO_PATTERN, parseCombo } from "./keys.ts";

const Direction = z.enum(DIRECTIONS);

/** A number from the "[12] button ..." lines of the page view. */
const PageRef = z
  .number()
  .int()
  .min(1)
  .max(999)
  .describe('number of a page element from the view, e.g. 12 for "[12] button"');

const WorkspaceRef = z
  .union([z.number().int().min(0).max(99), z.string().min(1).max(40)])
  .describe("workspace number, or its name");

/** Another window, named by app, title, position or workspace; leaving it out means the focused window. */
const TargetWindow = z
  .string()
  .min(1)
  .max(80)
  .optional()
  .describe(
    'app, title, or position/workspace of the window (e.g. "firefox on the left", "other firefox", "kitty on workspace 2"); omit for the focused window',
  );

export const FocusWorkspace = z
  .object({ action: z.literal("focus_workspace"), workspace: WorkspaceRef })
  .describe("Switch to a workspace.");

export const MoveToWorkspace = z
  .object({
    action: z.literal("move_to_workspace"),
    workspace: WorkspaceRef,
    follow: z.boolean().optional().describe("also switch to that workspace"),
    window: TargetWindow,
  })
  .describe("Move a window to a workspace.");

export const WorkspaceStep = z
  .object({ action: z.literal("workspace_step"), to: z.enum(["next", "previous", "back"]) })
  .describe("Switch to the next or previous workspace, or back to the last one.");

export const FocusDirection = z
  .object({ action: z.literal("focus_direction"), direction: Direction })
  .describe("Focus the neighbouring window in a direction.");

export const FocusWindow = z
  .object({
    action: z.literal("focus_window"),
    query: z
      .string()
      .min(1)
      .max(80)
      .describe(
        'app, title, or position/workspace of the window (e.g. "kitty", "firefox on the left")',
      ),
  })
  .describe("Focus an open window by app, title, position, or workspace.");

export const MoveWindow = z
  .object({ action: z.literal("move_window"), direction: Direction, window: TargetWindow })
  .describe("Move a window left, right, up or down in the layout.");

export const WINDOW_OPS = [
  "fullscreen",
  "floating",
  "sticky",
  "close",
  "split_horizontal",
  "split_vertical",
  "layout_tabbed",
  "layout_stacking",
  "layout_split",
  "scratchpad_hide",
  "scratchpad_show",
] as const;
export type WindowOp = (typeof WINDOW_OPS)[number];

export const WindowCommand = z
  .object({ action: z.literal("window"), op: z.enum(WINDOW_OPS), window: TargetWindow })
  .describe("Change a window or its layout. fullscreen, floating and sticky toggle.");

export const SwitchTab = z
  .object({
    action: z.literal("switch_tab"),
    tab: z.string().min(1).max(80).optional().describe("words from the tab's title or site"),
    number: z.number().int().min(1).max(9).optional().describe("position in the window; 9 = last"),
  })
  .refine((s) => (s.tab === undefined) !== (s.number === undefined), "give tab or number")
  .describe("Switch to a browser tab by its title or site, or by its number.");

export const CloseTab = z
  .object({
    action: z.literal("close_tab"),
    tab: z.string().min(1).max(80).optional().describe("words from the tab's title or site"),
    scope: z
      .enum(["one", "all", "other"])
      .optional()
      .describe(
        '"one" (default), "all" (every tab or all matching tab), or "other" (all except active)',
      ),
    browser: z.enum(["firefox", "chromium"]).optional().describe("optional browser filter"),
  })
  .refine(
    (s) => s.tab !== undefined || s.scope === "all" || s.scope === "other",
    "give tab, or scope 'all' or 'other'",
  )
  .describe("Close browser tab(s) by title/site or scope (all/other). Current tab: key ctrl+w.");

export const SwitchSession = z
  .object({
    action: z.literal("switch_session"),
    session: z.string().min(1).max(80).describe("words from the session's title or folder"),
    app: z
      .string()
      .min(1)
      .max(40)
      .optional()
      .describe('optional app or provider name to narrow by, e.g. "claude" or "antigravity"'),
  })
  .describe("Switch to an open agent session or conversation by its title or folder.");

export const OpenFile = z
  .object({
    action: z.literal("open_file"),
    file: z.string().min(1).max(120).describe("file name or part of its path, e.g. rounds.ts"),
    line: z.number().int().min(1).max(1_000_000).optional(),
  })
  .describe(
    "In VS Code: open a file of the workspace by name (or switch to it if open), optionally at a line.",
  );

export const GoToLine = z
  .object({ action: z.literal("go_to_line"), line: z.number().int().min(1).max(1_000_000) })
  .describe("In VS Code: jump to a line of the current editor.");

export const GoToSymbol = z
  .object({
    action: z.literal("go_to_symbol"),
    symbol: z.string().min(1).max(80).describe("a function, class or variable name"),
  })
  .describe("In VS Code: jump to a function, class or other symbol of the workspace by name.");

export const OpenUrl = z
  .object({
    action: z.literal("open_url"),
    url: z.string().min(3).max(500).describe("web address, e.g. github.com/settings"),
    new_tab: z.boolean().optional(),
  })
  .describe("Open a web address in the browser.");

export const WebSearch = z
  .object({ action: z.literal("web_search"), query: z.string().min(1).max(200) })
  .describe("Search the web with the browser's search engine.");

export const History = z
  .object({
    action: z.literal("history"),
    direction: z.enum(HISTORY_DIRECTIONS),
    count: z
      .number()
      .int()
      .min(1)
      .max(MAX_HISTORY_STEPS)
      .optional()
      .describe("how many pages, default 1"),
    browser: z
      .enum([...BROWSER_NAMES, "any"])
      .optional()
      .describe('only when the user names a browser; "any" for "in history" or "in the browser"'),
  })
  .describe(
    "Go back or forward a page in the focused window's history: the browser's tab history, or Alt+Left/Right in other apps.",
  );

export const Media = z
  .object({
    action: z.literal("media"),
    op: z.enum(MEDIA_OPS),
    seconds: z
      .number()
      .int()
      .min(-MAX_SEEK_SECONDS)
      .max(MAX_SEEK_SECONDS)
      .optional()
      .describe("seek only: seconds to move, negative to go back"),
  })
  .describe(
    "Control the playing video or audio: play, pause, toggle, next or previous video/track, seek (relative seconds), mute, unmute. Check the media: line.",
  );

export const ShowWindows = z
  .object({ action: z.literal("show_windows") })
  .describe("Show the user which windows are open on each workspace.");

export const Resize = z
  .object({
    action: z.literal("resize"),
    change: z.enum(["grow", "shrink", "set"]).describe("set: make it `amount` percent"),
    dimension: z
      .enum(["width", "height", "size"])
      .describe("size: along its split (width side by side, height when stacked)"),
    amount: z
      .number()
      .int()
      .min(1)
      .max(95)
      .optional()
      .describe(
        "percent of the screen: how much to grow or shrink (default 10), or the size to set",
      ),
    window: TargetWindow,
  })
  .describe("Resize a window; its tiled neighbours give or take the space. 'bigger' is grow size.");

export const PLACES = ["right", "left", "below", "above"] as const;

export const Launch = z
  .object({
    action: z.literal("launch"),
    app: z.string().min(1).max(60),
    place: z
      .enum(PLACES)
      .optional()
      .describe("where the new window goes, next to the focused window"),
  })
  .describe("Open an installed application by name; the next steps wait for its window.");

const ComboText = z
  .string()
  .min(1)
  .max(40)
  .refine((text) => parseCombo(text) !== undefined, "not a key combo like ctrl+t or Return")
  // Only in the JSON schema the planner gets: validation above also accepts "Control T", "enter".
  .meta({ pattern: CANONICAL_COMBO_PATTERN });

export const Key = z
  .object({
    action: z.literal("key"),
    combos: z
      .array(ComboText)
      .min(1)
      .max(6)
      .describe('key combos pressed in order, e.g. ["ctrl+t"] or ["ctrl+l", "ctrl+c"]'),
    ref: PageRef.optional().describe("a page element to focus first, then press the keys on it"),
  })
  .describe(
    "Press keys or shortcuts in the focused window, or on a numbered page element (voxwm focuses it first).",
  );

export const TypeText = z
  .object({
    action: z.literal("type"),
    text: z.string().min(1).max(500),
    submit: z.boolean().optional().describe("press Enter afterwards (e.g. to run a shell command)"),
    ref: PageRef.optional().describe("a text field of the page: replaces its content"),
    window: TargetWindow,
  })
  .describe(
    "Type text or run a shell command (with submit: true) in the focused window, a named window, or a page field.",
  );

export const Scroll = z
  .object({
    action: z.literal("scroll"),
    direction: Direction,
    amount: z.number().int().min(1).max(30).optional().describe("wheel clicks, default 5"),
    ref: PageRef.optional().describe("scroll this page element's box instead of the pointer's"),
  })
  .describe("Scroll the window under the pointer, or a page element.");

export const Click = z
  .object({
    action: z.literal("click"),
    target: z
      .string()
      .min(1)
      .max(120)
      .optional()
      .describe("visible text or a short description of it"),
    ref: PageRef.optional().describe(
      "a page element, by its number in the view; use it when listed",
    ),
    button: z.enum(MOUSE_BUTTONS).optional(),
    double: z.boolean().optional(),
  })
  .refine((s) => s.target !== undefined || s.ref !== undefined, "give target or ref")
  .describe(
    "Click a page element by its number, or something visible on screen found by looking at a screenshot.",
  );

export const SelectOption = z
  .object({
    action: z.literal("select"),
    ref: PageRef,
    option: z.string().min(1).max(120).describe("text or value of the option to choose"),
  })
  .describe("Choose an option in a page's select (dropdown) by the select's number.");

export const Look = z
  .object({ action: z.literal("look") })
  .describe("Take a screenshot of the screen to see pop-ups, overlays, or unlabeled items.");

export const Wait = z
  .object({ action: z.literal("wait"), ms: z.number().int().min(50).max(5000) })
  .describe("Wait, e.g. for a dialog to settle. Not needed after launch, which waits by itself.");

export const StepSchema = z.discriminatedUnion("action", [
  FocusWorkspace,
  WorkspaceStep,
  MoveToWorkspace,
  FocusDirection,
  FocusWindow,
  MoveWindow,
  WindowCommand,
  Resize,
  Launch,
  Key,
  TypeText,
  Scroll,
  Click,
  SelectOption,
  Look,
  Wait,
  ShowWindows,
  SwitchTab,
  CloseTab,
  SwitchSession,
  OpenFile,
  GoToLine,
  GoToSymbol,
  OpenUrl,
  WebSearch,
  History,
  Media,
]);

export type Step = z.infer<typeof StepSchema>;
export type ActionName = Step["action"];
export type StepOf<A extends ActionName> = Extract<Step, { action: A }>;

export const MAX_STEPS = 12;
export const StepListSchema = z.array(StepSchema).max(MAX_STEPS);

/** Where a plan came from. Plans the user did not spell out get more confirmations. */
export type PlanOrigin = "rule" | "macro" | "planner";

export interface Plan {
  readonly steps: readonly Step[];
  readonly origin: PlanOrigin;
  /** What the user said, for the bar and the logs. */
  readonly request: string;
  /** The planner wants to see the result and plan more steps (e.g. after a page loads). */
  readonly continues?: boolean;
  /** With continues: what is left to do, in the planner's words ("click the first video"). */
  readonly remaining?: string;
  /** The planner's judgement of the steps before this plan, from what the desktop shows now. */
  readonly check?: string;
  /** The planner says the request is done (success) or can't be done; absent: it continues. */
  readonly finish?: PlanFinish;
}

export interface PlanFinish {
  readonly success: boolean;
  readonly reason: string;
}
