/** Runs a plan's steps in order, asking for confirmation where the safety policy says to. */
import type { AppCatalog } from "../apps/catalog.ts";
import type { BrowserServices } from "../browser/types.ts";
import { CancelledError } from "../core/types.ts";
import type { Desktop } from "../desktop/types.ts";
import { type EditorServices, NO_EDITORS } from "../integrations/vscode.ts";
import { lazySnapshot } from "../intent/router.ts";
import type { DesktopSnapshot } from "../intent/types.ts";
import { NO_SESSIONS } from "../sessions/registry.ts";
import type { SessionServices } from "../sessions/types.ts";
import type { ElementLocator } from "../vision/locator.ts";
import type {
  ActionContext,
  ActionHandler,
  ActionHandlers,
  Risk,
  RiskContext,
} from "./handlers.ts";
import { BROWSER_WAIT_MS, LAUNCH_WAIT_MS } from "./handlers.ts";
import type { Plan, Step } from "./schema.ts";

export interface SafetyPolicy {
  readonly confirm: "risky" | "never";
  readonly terminals: readonly string[];
}

/** Asks the user a yes/no question; resolves false on no, timeout or cancel. */
export type Confirm = (question: string, signal: AbortSignal) => Promise<boolean>;

export interface ExecutorDeps {
  readonly desktop: Desktop;
  readonly apps: AppCatalog;
  readonly locator: ElementLocator;
  readonly browser: BrowserServices;
  readonly sessions?: SessionServices;
  readonly editors?: EditorServices;
  readonly handlers: ActionHandlers;
  readonly policy: SafetyPolicy;
  readonly confirm: Confirm;
  readonly notify: (title: string, body: string) => void;
  readonly onStep?: (description: string) => void;
  /** How long launch waits for the new window (default LAUNCH_WAIT_MS). */
  readonly launchWaitMs?: number;
  /** How long a tab action waits for a browser that is starting (default BROWSER_WAIT_MS). */
  readonly browserWaitMs?: number;
}

export interface ExecuteHooks {
  readonly onStepError?: (step: Step, error: unknown) => void;
}

export class Executor {
  readonly #deps: ExecutorDeps;

  constructor(deps: ExecutorDeps) {
    this.#deps = deps;
  }

  describe(step: Step): string {
    return this.#handler(step).describe(step);
  }

  async execute(plan: Plan, signal: AbortSignal, hooks?: ExecuteHooks): Promise<void> {
    const {
      desktop,
      apps,
      locator,
      browser,
      sessions = NO_SESSIONS,
      editors = NO_EDITORS,
      policy,
      confirm,
      notify,
      onStep,
    } = this.#deps;
    const terminals = new Set(policy.terminals.map((t) => t.toLowerCase()));
    for (const step of plan.steps) {
      signal.throwIfAborted();
      // A fresh view per step: earlier steps may have moved focus or opened windows.
      const snapshot = lazySnapshot(desktop.wm, signal);
      const handler = this.#handler(step);
      const description = handler.describe(step);
      const risk =
        policy.confirm === "never"
          ? "safe"
          : await this.#risk(handler, step, plan, snapshot, terminals);
      const gate = async (question = `${description}?`) => {
        if (risk === "safe") return;
        if (!(await confirm(question, signal))) throw new CancelledError("not confirmed");
      };
      const context: ActionContext = {
        desktop,
        apps,
        locator,
        browser,
        sessions,
        editors,
        signal,
        snapshot,
        gate,
        notify,
        launchWaitMs: this.#deps.launchWaitMs ?? LAUNCH_WAIT_MS,
        browserWaitMs: this.#deps.browserWaitMs ?? BROWSER_WAIT_MS,
      };
      onStep?.(description);
      try {
        if (!handler.gatesItself) await gate();
        await handler.run(step, context);
      } catch (error) {
        if (!signal.aborted && !(error instanceof CancelledError)) {
          hooks?.onStepError?.(step, error);
        }
        throw error;
      }
    }
  }

  async #risk(
    handler: ActionHandler<Step>,
    step: Step,
    plan: Plan,
    snapshot: () => Promise<DesktopSnapshot>,
    terminals: ReadonlySet<string>,
  ): Promise<Risk> {
    const context: RiskContext = {
      origin: plan.origin,
      focused: (await snapshot()).focused,
      isTerminal: (app) => terminals.has(app.toLowerCase()),
    };
    return handler.risk(step, context);
  }

  /** The handler for a step. The cast is safe: handlers are keyed by the step's own action. */
  #handler(step: Step): ActionHandler<Step> {
    return this.#deps.handlers[step.action] as ActionHandler<Step>;
  }
}
