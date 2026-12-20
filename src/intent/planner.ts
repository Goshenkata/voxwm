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
  steps: StepListSchema,
  done: z
    .boolean()
    .optional()
    .describe("false when you need to see the result before planning the rest"),
  next: z
    .string()
    .max(200)
    .optional()
    .describe('with "done": false, what is left to do, in a few words'),
});

/** Rounds of see-then-plan for one request, so a confused model can't loop forever. */
export const MAX_ROUNDS = 4;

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
"play some jazz on youtube" -> {"steps":[{"action":"open_url","url":"https://www.youtube.com/results?search_query=jazz","new_tab":false}],"done":false,"next":"click the first jazz video"}
  then, asked to "click the first jazz video" with the results page listed as [13] link "Lofi jazz – 3 hours": {"steps":[{"action":"click","ref":13}],"done":true}
"search for cats on this page", with [14] textbox "Search" listed -> {"steps":[{"action":"type","ref":14,"text":"cats","submit":true}]}
"sort by newest", with [7] combobox "Sort" = "Relevance" listed -> {"steps":[{"action":"select","ref":7,"option":"Newest"}]}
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
You are given the system and every workspace with its windows (position, focus, layout). Under a window: "tab N:" lines are its browser tabs, numbered lines like [12] button "Play" or [14] textbox "Search" = "jazz" the interactive items on the focused page (= shows a field's value), a "media:" line whether its video or audio is playing, "$" lines a terminal's recent commands and output, "<app> session:" / "<app> conversation:" lines its open agent sessions.
Reply with JSON: {"steps": [...], "done": true|false}. Actions:
${describeActions()}

Rules:
- Use as few steps as possible. Prefer window manager actions and keyboard shortcuts; use click only for something visible on screen with no shortcut.
- Key combos look like "ctrl+t", "ctrl+shift+t", "alt+Left", "Return", "Escape", "F5". Modifiers: ctrl, shift, alt, super.
- Common shortcuts: new tab ctrl+t, close tab ctrl+w, address bar ctrl+l, reload F5, copy ctrl+c, paste ctrl+v, save ctrl+s, find ctrl+f.
- To go back or forward a page (in a browser or any other app), use history, not keys.
- Only launch apps from the installed list.
- In a browser, use switch_tab for open tabs, open_url for addresses and web_search for searches. Act on a numbered page item by its number: click with "ref", type with "ref" (replaces the field's text; "submit": true presses Enter), select with "ref" and "option", scroll with "ref", key with "ref" (focus it first). Numbers are only valid for the view you were given; never invent one. Without a number, click's "target" is the quoted name of an item, copied exactly.
- Use switch_session to switch to an open agent session or conversation, using words from its session line (and optional "app" to narrow by provider when several apps have sessions).
- "workspace N" always means focus_workspace N, even when that workspace is empty or not listed; workspace_step is only for "next", "previous" and "last".
- Steps run in order; each acts on the window focused after the step before. launch focuses the new window, so typing right after it goes there; never add focus_window after a launch, and "done": true once the launch was all that was asked.
- To run a shell command, open or focus the terminal, then type the command with "submit": true. Use this system's own commands (see System). Terminal programs (vim, nvim, htop, the text editor) are run this way too, never launched as apps.
- A program running in a terminal (its "running:" line) is controlled with keys and typing, not window actions: vim/nvim: key Escape, then type ":wq" (save and quit), ":q" or ":q!" (quit without saving) with "submit": true; stop a running command with ctrl+c; leave htop, less or man with q. To rerun or fix a command, type the new command line in full, taken from the "$" line.
- Windows are closed, moved and focused with window, move_window and focus_window (window: an app name, "terminal" or "browser"); close_tab and switch_tab are only for browser tabs.
- To play or find something on YouTube, open https://www.youtube.com/results?search_query=<words> and continue ("done": false) to click a result.
- media controls the page's video or audio (play, pause, next, seek by seconds, mute). After opening or clicking a video or song, use media play to make sure it plays when the "media:" line says paused or shows none yet.
- launch with "place" puts the new window right/left/below/above the focused window; focus_window another window first to place it next to that one.
- Set "done": false only when later steps depend on what you can't see yet, such as search results, and say in "next" what is left; you will then be asked to do just that, with the new page. Otherwise "done": true.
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
    const view = await this.#options.view.describe(snapshot, context.signal);
    const apps = `Installed apps: ${context.apps.names().slice(0, 80).join(", ")}`;
    const desktop = [this.#options.system ?? "", view, apps].filter(Boolean).join("\n");
    const request = context.remaining
      ? [
          `Request: "${context.remaining}"`,
          `(This finishes "${utterance.raw}"; already done: ${(context.history ?? []).join(", ")}.)`,
        ].join("\n")
      : `Request: "${utterance.raw}"`;
    const reply = await this.#ollama.structured(PlanReply, {
      model: this.#options.model,
      think: this.#options.think,
      contextLength: this.#options.contextLength,
      timeoutMs: this.#options.timeoutMs,
      signal: context.signal,
      maxTokens: 600,
      messages: [
        { role: "system", content: systemPrompt(this.#options.windowManager) },
        { role: "user", content: `${desktop}\n\n${request}` },
      ],
    });
    if (reply.steps.length === 0)
      return { kind: "ignore", reason: "the planner had no steps for it" };
    return {
      kind: "plan",
      plan: {
        steps: reply.steps,
        origin: "planner",
        request: utterance.raw,
        ...(reply.done === false ? { continues: true } : {}),
        ...(reply.done === false && reply.next ? { remaining: reply.next } : {}),
      },
    };
  }
}
