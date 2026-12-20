/**
 * The slow path: asks an Ollama model to turn a request into steps. Ollama constrains the reply to
 * the step schema, so the model can pick wrong steps but never malformed ones.
 */
import { z } from "zod";
import { StepListSchema, StepSchema } from "../actions/schema.ts";
import type { OllamaClient } from "../llm/ollama.ts";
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
"open a new tab and go to github.com" -> {"steps":[{"action":"key","combos":["ctrl+t"]},{"action":"type","text":"github.com","submit":true}]}
"put this on workspace 4 and go there" -> {"steps":[{"action":"move_to_workspace","workspace":4,"follow":true}]}
"open firefox and search for cats" -> {"steps":[{"action":"launch","app":"Firefox"},{"action":"wait","ms":1500},{"action":"key","combos":["ctrl+l"]},{"action":"type","text":"cats","submit":true}]}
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
- If the request is not something to do on the desktop, or you are unsure, reply {"steps": []}.

${EXAMPLES}`;
}

export function describeDesktop(snapshot: DesktopSnapshot, apps: readonly string[]): string {
  const focused = snapshot.focused ? `${snapshot.focused.app} "${snapshot.focused.title}"` : "none";
  const workspaces = snapshot.workspaces
    .map((w) => (w.focused ? `${w.name} (focused)` : w.name))
    .join(", ");
  const windows = snapshot.windows
    .slice(0, 25)
    .map((w) => `${w.app} "${w.title.slice(0, 60)}" on ${w.workspace}`)
    .join("; ");
  return [
    `Focused window: ${focused}`,
    `Workspaces: ${workspaces}`,
    `Open windows: ${windows || "none"}`,
    `Installed apps: ${apps.slice(0, 80).join(", ")}`,
  ].join("\n");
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
    const desktop = describeDesktop(await context.snapshot(), context.apps.names());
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
