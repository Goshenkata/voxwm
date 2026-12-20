/**
 * The slow path: asks an Ollama model to turn a request into steps. Ollama constrains the reply to
 * the step schema, so the model can pick wrong steps but never malformed ones.
 */
import { z } from "zod";
import { StepListSchema, StepSchema } from "../actions/schema.ts";
import { browserOfApp, hostOf } from "../browser/types.ts";
import type { OllamaClient } from "../llm/ollama.ts";
import { describeWindows } from "./describe.ts";
import type { DesktopSnapshot, Intent, ResolveContext, Resolver, Utterance } from "./types.ts";

export interface PlannerOptions {
  readonly model: string;
  readonly think?: boolean | undefined;
  readonly contextLength?: number | undefined;
  readonly timeoutMs: number;
  readonly windowManager: string;
}

const PlanReply = z.object({ steps: StepListSchema });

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
"go to my email" -> {"steps":[{"action":"switch_tab","tab":"Gmail"}]}
"put this on workspace 4 and go there" -> {"steps":[{"action":"move_to_workspace","workspace":4,"follow":true}]}
"look up the weather in Sofia" -> {"steps":[{"action":"web_search","query":"weather in Sofia"}]}
"click the sign in button" -> {"steps":[{"action":"click","target":"Sign in button"}]}
"what's the weather like" -> {"steps":[]}`;

export function systemPrompt(windowManager: string): string {
  return `You turn voice commands into steps on a Linux desktop running the ${windowManager} tiling window manager.
Reply with JSON: {"steps": [...]}. Actions:
${describeActions()}

Rules:
- Use as few steps as possible. Prefer window manager actions and keyboard shortcuts; use click only for something visible on screen with no shortcut.
- Key combos look like "ctrl+t", "ctrl+shift+t", "alt+Left", "Return", "Escape", "F5". Modifiers: ctrl, shift, alt, super.
- Common shortcuts: new tab ctrl+t, close tab ctrl+w, address bar ctrl+l, reload F5, back alt+Left, copy ctrl+c, paste ctrl+v, save ctrl+s, find ctrl+f.
- Only launch apps from the installed list.
- In a browser, use switch_tab for open tabs, open_url for addresses and web_search for searches. For click, use the element's name from "Clickable on this page" when it is listed.
- If the request is not something to do on the desktop, or you are unsure, reply {"steps": []}.

${EXAMPLES}`;
}

export function describeDesktop(snapshot: DesktopSnapshot, apps: readonly string[]): string {
  return `${describeWindows(snapshot)}\nInstalled apps: ${apps.slice(0, 80).join(", ")}`;
}

/** The focused browser's tabs and, with page control, the page's links and buttons. */
export async function describeBrowser(
  snapshot: DesktopSnapshot,
  context: ResolveContext,
): Promise<string> {
  const focused = snapshot.focused;
  const browser = focused && browserOfApp(focused.app);
  if (!browser) return "";
  const { tabs, page } = context.browser;
  const [all, elements] = await Promise.all([
    tabs.tabs(context.signal).catch(() => []),
    page.handles(browser) ? page.elements(browser, context.signal).catch(() => []) : [],
  ]);
  const here = all.filter((t) => t.browser === browser && t.windowFocused).slice(0, 25);
  const lines: string[] = [];
  if (here.length) {
    lines.push(
      `Tabs in this ${browser} window:`,
      ...here.map(
        (t) =>
          `  ${t.index + 1}. ${t.title.slice(0, 70)} (${hostOf(t.url)})${t.active ? " [current]" : ""}`,
      ),
    );
  }
  if (elements.length) lines.push("Clickable on this page:", ...elements.map((e) => `  ${e}`));
  return lines.join("\n");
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
    const browser = await describeBrowser(snapshot, context);
    const desktop = [describeDesktop(snapshot, context.apps.names()), browser]
      .filter(Boolean)
      .join("\n");
    const reply = await this.#ollama.structured(PlanReply, {
      model: this.#options.model,
      think: this.#options.think,
      contextLength: this.#options.contextLength,
      timeoutMs: this.#options.timeoutMs,
      signal: context.signal,
      maxTokens: 400,
      messages: [
        { role: "system", content: systemPrompt(this.#options.windowManager) },
        { role: "user", content: `${desktop}\n\nRequest: "${utterance.raw}"` },
      ],
    });
    if (reply.steps.length === 0)
      return { kind: "ignore", reason: "the planner had no steps for it" };
    return {
      kind: "plan",
      plan: { steps: reply.steps, origin: "planner", request: utterance.raw },
    };
  }
}
