/**
 * First resolver: when the focused window takes dictation (a chat app, a chat program in a
 * terminal), the words are typed into it. Saying the command word first ("computer, go to
 * workspace 2") makes it a command as usual.
 */
import type { WindowIntegration } from "../integrations/types.ts";
import type { Intent, ResolveContext, Resolver, Utterance } from "./types.ts";

export class DictationResolver implements Resolver {
  readonly name = "dictation";
  readonly #integrations: readonly WindowIntegration[];

  constructor(integrations: readonly WindowIntegration[]) {
    this.#integrations = integrations.filter((i) => i.dictate !== undefined);
  }

  async resolve(utterance: Utterance, context: ResolveContext): Promise<Intent | undefined> {
    if (utterance.addressed || this.#integrations.length === 0) return undefined;
    const focused = (await context.snapshot()).focused;
    if (!focused) return undefined;
    for (const integration of this.#integrations) {
      const plan = await integration.dictate?.(focused, utterance, context.signal);
      if (plan) return { kind: "plan", plan };
    }
    return undefined;
  }
}
