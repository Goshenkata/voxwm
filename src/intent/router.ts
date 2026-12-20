import type { WindowManager } from "../desktop/types.ts";
import type { DesktopSnapshot, Intent, ResolveContext, Resolver, Utterance } from "./types.ts";

/** Tries resolvers in order (rules, then the planner) and returns the first intent. */
export class IntentRouter {
  readonly #resolvers: readonly Resolver[];

  constructor(resolvers: readonly Resolver[]) {
    this.#resolvers = resolvers;
  }

  async resolve(utterance: Utterance, context: ResolveContext): Promise<Intent> {
    if (!utterance.text) return { kind: "ignore", reason: "nothing to do" };
    for (const resolver of this.#resolvers) {
      const intent = await resolver.resolve(utterance, context);
      if (intent) return intent;
    }
    return { kind: "ignore", reason: "no command matched" };
  }
}

/** A snapshot getter that asks the window manager once, on first use. */
export function lazySnapshot(
  wm: WindowManager,
  signal: AbortSignal,
): () => Promise<DesktopSnapshot> {
  let pending: Promise<DesktopSnapshot> | undefined;
  return () => {
    pending ??= Promise.all([wm.windows(signal), wm.workspaces(signal)]).then(
      ([windows, workspaces]) => ({
        windows,
        workspaces,
        focused: windows.find((w) => w.focused),
      }),
    );
    return pending;
  };
}
