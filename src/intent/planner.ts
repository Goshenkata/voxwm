/**
 * The slow path: asks an Ollama model to turn a request into steps. Ollama constrains the reply to
 * the step schema, so the model can pick wrong steps but never malformed ones.
 */
import { z } from "zod";
import { StepListSchema, StepSchema } from "../actions/schema.ts";
import type { DesktopView } from "../integrations/view.ts";
import type { OllamaClient } from "../llm/ollama.ts";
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
}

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
"open a terminal on the right and run htop" -> {"steps":[{"action":"launch","app":"terminal","place":"right"},{"action":"type","text":"htop","submit":true}]}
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
You are given the system and every workspace with its windows (position, focus, layout). Under a window: "tab N:" lines are its browser tabs, numbered lines like [12] button "Play" or [14] textbox "Search" = "jazz" the interactive items on the focused page (= shows a field's value), a "media:" line whether its video or audio is playing, "$" lines a terminal's recent commands and output, "<app> session:" / "<app> conversation:" lines its open agent sessions, "folder:" / "editor:" lines a VS Code window's folder and open files.
Reply with JSON: {"check": "...", "steps": [...], "finish": {"success": true, "reason": "..."}}. Actions:
${describeActions()}

Rules:
- Use as few steps as possible. Prefer window manager actions and keyboard shortcuts; use click only for something visible on screen with no shortcut.
- Key combos look like "ctrl+t", "ctrl+shift+t", "alt+Left", "Return", "Escape", "F5". Modifiers: ctrl, shift, alt, super.
- Common shortcuts: new tab ctrl+t, close tab ctrl+w, address bar ctrl+l, reload F5, copy ctrl+c, paste ctrl+v, save ctrl+s, find ctrl+f.
- To go back or forward a page (in a browser or any other app), use history, not keys.
- Only launch apps from the installed list.
- In a browser, use switch_tab for open tabs, open_url for addresses and web_search for searches. Act on a numbered page item by its number: click with "ref", type with "ref" (replaces the field's text; "submit": true presses Enter), select with "ref" and "option", scroll with "ref", key with "ref" (focus it first). Numbers are only valid for the view you were given; never invent one. Without a number, click's "target" is the quoted name of an item, copied exactly.
- Use switch_session to switch to an open agent session or conversation, using words from its session line (and optional "app" to narrow by provider when several apps have sessions).
- In VS Code use open_file (a file name from an "editor:" line or the workspace; it switches to the file when open), go_to_line and go_to_symbol.
- "workspace N" always means focus_workspace N, even when that workspace is empty or not listed; workspace_step is only for "next", "previous" and "last".
- Steps run in order; each acts on the window focused after the step before. launch focuses the new window, so typing right after it goes there; never add focus_window after a launch, and finish once the launch was all that was asked.
- To run a shell command, open or focus the terminal, then type the command with "submit": true. Use this system's own commands (see System). Terminal programs (vim, nvim, htop, the text editor) are run this way too, never launched as apps.
- A program running in a terminal (its "running:" line) is controlled with keys and typing, not window actions: vim/nvim: key Escape, then type ":wq" (save and quit), ":q" or ":q!" (quit without saving) with "submit": true; stop a running command with ctrl+c; leave htop, less or man with q. To rerun or fix a command, type the new command line in full, taken from the "$" line.
- Windows are closed, moved and focused with window, move_window and focus_window (window: an app name, "terminal" or "browser"); close_tab and switch_tab are only for browser tabs.
- To play or find something on YouTube, even with YouTube open, open_url https://www.youtube.com/results?search_query=<words> (never web_search) and continue to click a result.
- media controls the page's video or audio (play, pause, next, seek by seconds, mute). After opening or clicking a video or song, use media play to make sure it plays when the "media:" line says paused or shows none yet; when it says playing, the goal is met: don't press play or pause again.
- launch with "place" puts the new window right/left/below/above the focused window; focus_window another window first to place it next to that one.
- Leave out "finish" only when later steps depend on what you can't see yet, such as search results, and say in "next" what is left; you will then see the desktop again and plan the rest. Otherwise finish: "success": true when your steps complete the request, false (with no steps) when it can't be done.
- When continuing a request, first say in "check", in one short sentence, whether the steps so far worked, judged from the desktop now. Then plan from your check: if it says the request is done, finish with no steps; if a step failed or had no effect, try another way, not the same steps again.
- If the request is not something to do on the desktop, or you are unsure, reply {"steps": []}.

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
    const apps = `Installed apps: ${context.apps.names().slice(0, 80).join(", ")}`;
    const desktop = [this.#options.system ?? "", view, apps].filter(Boolean).join("\n");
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
          { role: "user", content: `${desktop}\n\n${requestText(utterance, context)}` },
        ],
      },
    );
    return replyIntent(reply, utterance, continuing);
  }
}

/** The planner's reply, as the model gives it. */
export type PlannerReply = z.infer<typeof PlanReply>;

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
  const finish =
    reply.finish ?? (!continuing && !reply.next ? { success: true, reason: "done" } : undefined);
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
      ...(!finish && reply.next ? { remaining: reply.next } : {}),
    },
  };
}

/** The request, and when continuing it, what was done so far and what to do now. */
function requestText(utterance: Utterance, context: ResolveContext): string {
  const request = `Request: "${utterance.raw}"`;
  if (!context.history?.length) return request;
  return [
    request,
    `Done so far, oldest first:\n${context.history.map((line) => `- ${line}`).join("\n")}`,
    ...(context.remaining ? [`Left to do, as you said: ${context.remaining}`] : []),
    context.verify
      ? "You finished, but the last steps' effect wasn't visible yet. Check the desktop above: if the request is done, finish with no steps; else give the steps still needed."
      : "Check the desktop above, then give the steps still needed, and finish when the request is done or can't be done.",
  ].join("\n");
}
