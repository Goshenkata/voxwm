/**
 * The slow path: asks an Ollama model to turn a request into steps. Ollama constrains the reply to
 * the step schema, so the model can pick wrong steps but never malformed ones.
 */
import { z } from "zod";
import { StepListSchema, StepSchema } from "../actions/schema.ts";
import type { DesktopView } from "../integrations/view.ts";
import type { OllamaClient } from "../llm/ollama.ts";
import { describeFocus } from "./describe.ts";
import type { Intent, ResolveContext, Resolver, Utterance } from "./types.ts";

export interface PlannerOptions {
  readonly model: string;
  readonly think?: boolean | undefined;
  readonly contextLength?: number | undefined;
  readonly timeoutMs: number;
  readonly windowManager: string;
  /** describeSystem's text: distribution, package managers, terminal, browser, editor. */
  readonly system?: string;
  /** Workspaces, windows and what each window's integration knows. */
  readonly view: DesktopView;
  /** Captures a screenshot of the focused monitor on every planner call (when planner.vision is "always"). */
  readonly captureScreen?: (signal: AbortSignal) => Promise<string | undefined>;
  /** Called before each planner Ollama call, for logging whether vision was attached. */
  readonly onResolve?: (info: { readonly vision: boolean; readonly request: string }) => void;
}

/** Guidance appended to the user message whenever a monitor screenshot is attached. */
export const SCREEN_NOTE =
  "A screenshot of the focused monitor is attached (do not call look). Use it to see videos, pop-ups, overlays, and visual positions. Numbers like [1], [2] belong ONLY to the exact text lines listed above — never invent or reuse a ref for a video, button, or card you only see in the screenshot; use click with a clear target description instead (its visible title or button label; for a toggle or repeated button include its row label like 'OFF toggle next to Dark Mode'; for pop-ups click its close/dismiss button or press Escape).";

const PlanReply = z.object({
  check: z
    .string()
    .max(200)
    .optional()
    .describe("when continuing a request: did the steps so far work, judged from the desktop now"),
  steps: StepListSchema,
  finish: z
    .object({
      success: z.boolean().describe("true: the request is done; false: it can't be done"),
      reason: z.string().max(80).describe("why, in a few words"),
    })
    .optional()
    .describe("leave out only when you need to see the result before planning the rest"),
  next: z
    .string()
    .max(200)
    .optional()
    .describe("without finish: what is left to do, in a few words"),
});

/** When continuing a request the model must judge the result first: it plans better after it. */
const ContinueReply = PlanReply.extend({
  check: z
    .string()
    .min(1)
    .max(160)
    .describe("one short sentence: did the steps so far work, judged from the desktop now"),
});

/** One line per action, generated from the schemas so the prompt never drifts from them. */
export function describeActions(): string {
  return StepSchema.options
    .map((option) => {
      const { action, ...fields } = option.shape;
      const names = Object.entries(fields).map(([name, field]) =>
        field.safeParse(undefined).success ? `${name}?` : name,
      );
      return `- ${action.value} {${names.join(", ")}}: ${option.description ?? ""}`;
    })
    .join("\n");
}

const EXAMPLES = `Examples:
"open github in a new tab" -> {"steps":[{"action":"open_url","url":"github.com","new_tab":true}]}
"open youtube" (with a browser already open on any workspace) -> {"steps":[{"action":"open_url","url":"https://www.youtube.com","new_tab":true}]}
"open a terminal on the right and run htop" -> {"steps":[{"action":"launch","app":"terminal","place":"right"},{"action":"type","text":"htop","submit":true}]}
"run git status in the terminal" (with kitty already open) -> {"steps":[{"action":"type","text":"git status","submit":true,"window":"terminal"}]}
"open firefox with a terminal on the right and open vim in it" -> {"steps":[{"action":"launch","app":"browser"},{"action":"launch","app":"terminal","place":"right"},{"action":"type","text":"nvim","submit":true}]}
"close the terminal" -> {"steps":[{"action":"window","op":"close","window":"terminal"}]}
"make the browser a lot bigger" -> {"steps":[{"action":"resize","change":"grow","dimension":"size","amount":20,"window":"browser"}]}
"give the terminal most of the screen" -> {"steps":[{"action":"resize","change":"set","dimension":"size","amount":75,"window":"terminal"}]}
"split the screen evenly between them" (two windows side by side) -> {"steps":[{"action":"resize","change":"set","dimension":"width","amount":50}]}
"quit vim without saving", with a terminal running nvim -> {"steps":[{"action":"key","combos":["Escape"]},{"action":"type","text":":q!","submit":true}]}
"put firefox and the terminal side by side on workspace 3" -> {"steps":[{"action":"move_to_workspace","workspace":3,"window":"firefox"},{"action":"move_to_workspace","workspace":3,"window":"terminal","follow":true}]}
"play some jazz on youtube", even with YouTube open -> {"steps":[{"action":"open_url","url":"https://www.youtube.com/results?search_query=jazz","new_tab":false}],"next":"click the first jazz video"}
  then, with the results page listed as [13] link "Lofi jazz – 3 hours": {"check":"the results page lists jazz videos","steps":[{"action":"click","ref":13}],"finish":{"success":true,"reason":"opened the first jazz video"}}
  then, if its "media:" line says paused (or there is none yet): {"check":"the video is open but paused","steps":[{"action":"media","op":"play"}],"finish":{"success":true,"reason":"the video is playing"}}
  then, if it says playing: {"check":"the video is playing","steps":[],"finish":{"success":true,"reason":"the video is playing"}}
"search for cats on this page", with [14] textbox "Search" listed -> {"steps":[{"action":"type","ref":14,"text":"cats","submit":true}]}
"sort by newest", with [7] combobox "Sort" = "Relevance" listed -> {"steps":[{"action":"select","ref":7,"option":"Newest"}]}
"open the settings of my bank app" (no such app installed) -> {"steps":[],"finish":{"success":false,"reason":"no bank app is installed"}}
"go to my email" -> {"steps":[{"action":"switch_tab","tab":"Gmail"}]}
"switch to the claude session about the database" -> {"steps":[{"action":"switch_session","session":"database","app":"claude"}]}
"put this on workspace 4 and go there" -> {"steps":[{"action":"move_to_workspace","workspace":4,"follow":true}]}
"look up the weather in Sofia" -> {"steps":[{"action":"web_search","query":"weather in Sofia"}]}
"go back a few pages" -> {"steps":[{"action":"history","direction":"back","count":3}]}
"skip ahead a minute" -> {"steps":[{"action":"media","op":"seek","seconds":60}]}
"click the sign in button" -> {"steps":[{"action":"click","target":"Sign in button"}]}
"what's the weather like" -> {"steps":[]}`;

export function systemPrompt(windowManager: string): string {
  return `You turn voice commands into steps on a Linux desktop running the ${windowManager} tiling window manager.

# What you are given
The system, the installed apps, and every workspace with its windows (position, focus, layout). Under a window:
- "tab N: ..." lines: its browser tabs.
- Numbered lines like [12] button "Play" or [14] textbox "Search" = "jazz": the interactive items on the focused page ("=" shows a field's value).
- "media: ..." line: whether the page's video or audio is playing. Only a page with this line has a video or song.
- "$ ..." lines: a terminal's recent commands and output; "running: ..." the program running in it.
- "<app> session: ..." / "<app> conversation: ...": its open agent sessions.
- "folder: ..." / "editor: ...": a VS Code window's folder and open files.

# Reply
JSON: {"check": "...", "steps": [...], "finish": {"success": true, "reason": "..."}, "next": "..."}
- Steps run in order; each acts on the window focused after the step before. Never stop at focus_window alone when the request also asks to run, type, open, or click something in that window—include those steps right after focus_window.
- finish: "success": true when your steps complete the request; false, with no steps, when it can't be done.
- Leave out finish only when later steps depend on something you can't see yet, such as search results; then say in "next" what is left. You will see the desktop again and plan the rest.
- If the request is not something to do on this desktop (a question, a joke, chat), or you are unsure, reply {"steps": []}. Don't turn it into a web search. ("copy this", "undo that" and the like are desktop commands: press their shortcut.)

# Actions
${describeActions()}

# Rules
Windows and apps:
- Use as few steps as possible: window manager actions first, then keyboard shortcuts, then clicks.
- "workspace N" always means focus_workspace N, even when that workspace is empty or not listed; workspace_step is only for "next", "previous" and "last".
- Close, move and focus windows with window, move_window and focus_window (window: an app name, "terminal", "browser", or a position/workspace qualifier like "firefox on the left" or "other firefox"). "switch to X" for an open window means focus_window X. To do something in an app that is already open, focus_window it first in the same plan instead of launching a second window.
- Only launch apps from the installed list. launch focuses the new window and waits for it, so typing right after it goes there; never add focus_window or wait after a launch, and finish once the launch was all that was asked. "place" puts it right/left/below/above the focused window; focus_window another window first to place it next to that one.
- For a pop-up, dialog, or visual position not in the view, use look to see the screen, click with a visual target, or Escape instead of giving up.

Keys and terminals:
- Key combos look like "ctrl+t", "ctrl+shift+t", "Return", "Escape", "F5". Modifiers: ctrl, shift, alt, super. Common shortcuts: new tab ctrl+t, close the current tab ctrl+w, address bar ctrl+l, reload F5, copy ctrl+c, paste ctrl+v, save ctrl+s, find ctrl+f.
- To run a shell command in an open terminal, use type with "window": "terminal" and "submit": true (it focuses the terminal first); if no terminal is open, launch "terminal" then type with "submit": true, using this system's own commands (see System). Terminal programs (vim, nvim, htop, the text editor) are run this way too, never launched as apps.
- A program running in a terminal is controlled with keys and typing, not window actions. vim/nvim: key Escape, then type ":wq" (save and quit), ":q" or ":q!" (quit without saving) with "submit": true. Stop a running command with ctrl+c; leave htop, less or man with q. To rerun or fix a command, type the whole new command line, taken from the "$" line.

Browsers and pages:
- switch_tab for open tabs, close_tab to close one or all/other tabs, open_url for websites/addresses, web_search for searches, history to go back or forward a page (in any app; not keys). When a browser is already open, NEVER launch a browser to open a website or search—use open_url (with new_tab: true) or web_search directly (they reuse and focus the open browser).
- Act on a numbered page item by its number ("ref"): click, type (replaces the field's text; "submit": true presses Enter), select (with "option"), scroll, key. Numbers are valid only for the view you were given; never invent one. click with "target" (an item's name, copied exactly) is only for something on screen without a number.
- To play or find something on YouTube, even with YouTube open, open_url https://www.youtube.com/results?search_query=<words> (never web_search) without finish, then click a result once the page loads.
- media controls the page's video or audio (play, pause, next, seek by seconds, mute), and only works on a page with a "media:" line. When that line says paused, never finish or click the video again—use media play. When it says playing, the goal is met: don't press play or pause again, and don't click the video again.

Agent sessions and VS Code:
- switch_session switches to an open agent session or conversation, by words from its session line ("app" narrows it to one provider).
- In VS Code use open_file (a file name from an "editor:" line or the workspace; it switches to the file when open), go_to_line and go_to_symbol.

# Continuing a request
When you are told what was done so far:
- First say in "check", in one short sentence, what the desktop shows now (the tab title, the page items, the "media:" line) and whether that means the steps worked. Judge only from the desktop above, not from what the earlier steps expected.
- Then plan from your check: if the request is done, finish with no steps. If the page shows it can't be done (no results, an error page), finish with "success": false and no steps. If a step failed or had no effect, try another way, not the same steps again.

${EXAMPLES}`;
}

export class OllamaPlanner implements Resolver {
  readonly name = "planner";
  readonly #ollama: OllamaClient;
  readonly #options: PlannerOptions;

  constructor(ollama: OllamaClient, options: PlannerOptions) {
    this.#ollama = ollama;
    this.#options = options;
  }

  async resolve(utterance: Utterance, context: ResolveContext): Promise<Intent> {
    const snapshot = await context.snapshot();
    const view = context.view ?? (await this.#options.view.describe(snapshot, context.signal));
    const screenImage =
      context.screenImage ??
      (this.#options.captureScreen
        ? await this.#options.captureScreen(context.signal).catch(() => undefined)
        : undefined);
    this.#options.onResolve?.({ vision: Boolean(screenImage), request: utterance.raw });
    const apps = `Installed apps: ${context.apps.names().slice(0, 80).join(", ")}`;
    const desktop = [describeFocus(snapshot), this.#options.system ?? "", view, apps]
      .filter(Boolean)
      .join("\n");
    const continuing = Boolean(context.history?.length);
    const reply: PlannerReply = await this.#ollama.structured(
      continuing ? ContinueReply : PlanReply,
      {
        model: this.#options.model,
        think: this.#options.think,
        contextLength: this.#options.contextLength,
        timeoutMs: this.#options.timeoutMs,
        signal: context.signal,
        maxTokens: 600,
        messages: [
          { role: "system", content: systemPrompt(this.#options.windowManager) },
          {
            role: "user",
            content: `${desktop}\n\n${requestText(utterance, context, Boolean(screenImage))}`,
            ...(screenImage ? { images: [screenImage] } : {}),
          },
        ],
      },
    );
    return replyIntent(reply, utterance, continuing);
  }
}

/** The planner's reply, as the model gives it. */
export type PlannerReply = z.infer<typeof PlanReply>;

/** Actions that make forward progress toward a goal (never cleanup/teardown like close_tab). */
const PROGRESS_ACTIONS = new Set([
  "click",
  "open_url",
  "web_search",
  "type",
  "select",
  "media",
  "look",
  "history",
  "switch_tab",
  "switch_session",
  "open_file",
]);

/**
 * A reply as an intent. A first reply that doesn't say what's left is all there is to it (the
 * one-call path), and one without steps is not a desktop command. When continuing a request,
 * only an explicit finish ends it, and no steps is a valid answer ("it's done").
 */
export function replyIntent(
  reply: PlannerReply,
  utterance: Utterance,
  continuing: boolean,
): Intent {
  // Small models sometimes set finish.success=false to mean "not done yet" while also emitting
  // forward-progress steps (e.g. "previous click failed, trying next best match"). Run those
  // steps and check the result next round; keep finish.success=false for empty or teardown replies.
  const contradictedFail =
    reply.finish?.success === false &&
    reply.steps.length > 0 &&
    reply.steps.every((s) => PROGRESS_ACTIONS.has(s.action));
  const finish = contradictedFail
    ? undefined
    : (reply.finish ??
      (!continuing && !reply.next ? { success: true, reason: "done" } : undefined));
  const remaining = !finish
    ? (reply.next ?? (contradictedFail ? reply.finish?.reason : undefined))
    : undefined;
  if (reply.steps.length === 0 && !continuing)
    return { kind: "ignore", reason: reply.finish?.reason ?? "the planner had no steps for it" };
  return {
    kind: "plan",
    plan: {
      steps: reply.steps,
      origin: "planner",
      request: utterance.raw,
      ...(reply.check ? { check: reply.check } : {}),
      ...(finish ? { finish } : { continues: true }),
      ...(remaining ? { remaining } : {}),
    },
  };
}

/** The request, and when continuing it, what was done so far and what to do now. */
function requestText(utterance: Utterance, context: ResolveContext, hasScreen: boolean): string {
  const request = `Request: "${utterance.raw}"`;
  const recentBlock = context.recentHistory?.length
    ? [
        "Recent commands (oldest first — use for vague follow-ups, pronouns, or misheard words):",
        ...context.recentHistory.map((line) => `- ${line}`),
        'Follow-up rule: match the last command — after a workspace switch ("workspace N"), "go back"/"take me back" means workspace_step "back"; after a browser click, it means history "back"; to close the current tab use key ctrl+w (never scope "other"); to search or refine a search use web_search (never type).',
      ].join("\n")
    : undefined;
  const screenNote = hasScreen ? SCREEN_NOTE : undefined;
  if (!context.history?.length) {
    return [recentBlock, request, screenNote].filter(Boolean).join("\n");
  }
  return [
    ...(recentBlock ? [recentBlock] : []),
    request,
    ...(screenNote ? [screenNote] : []),
    `Done so far, oldest first:\n${context.history.map((line) => `- ${line}`).join("\n")}`,
    ...(context.remaining ? [`Left to do, as you said: ${context.remaining}`] : []),
    context.verify
      ? "You finished, but the last steps' effect wasn't visible yet. Check the desktop above: if the request is done, finish with no steps; else give the steps still needed."
      : "Check the desktop above, then give the steps still needed, and finish when the request is done or can't be done.",
  ].join("\n");
}
