/**
 * Runs a planned request to the end. When the planner marks a plan as continuing (it needs to see
 * the result, such as search results, before planning the rest), the steps run, the page is given
 * time to change, and the planner is asked again with what was done, up to MAX_ROUNDS.
 */
import type { Executor } from "../actions/executor.ts";
import type { Plan } from "../actions/schema.ts";
import type { AppCatalog } from "../apps/catalog.ts";
import { focusedPageElements, waitForPageChange } from "../browser/actions.ts";
import type { BrowserServices } from "../browser/types.ts";
import type { Desktop } from "../desktop/types.ts";
import { MAX_ROUNDS } from "../intent/planner.ts";
import { type IntentRouter, lazySnapshot } from "../intent/router.ts";
import type { Utterance } from "../intent/types.ts";
import { NO_SESSIONS } from "../sessions/registry.ts";
import type { SessionServices } from "../sessions/types.ts";

export interface RoundDeps {
  readonly desktop: Desktop;
  readonly apps: AppCatalog;
  readonly browser: BrowserServices;
  readonly sessions?: SessionServices;
  readonly router: IntentRouter;
  readonly executor: Pick<Executor, "execute" | "describe">;
  /** Waits for the page after a round; replaceable in tests. */
  readonly waitForPage?: typeof waitForPageChange;
}

const sameSteps = (a: Plan, b: Plan) => JSON.stringify(a.steps) === JSON.stringify(b.steps);

/** Executes `first` and any follow-up rounds; calls `onPlan` before each round runs. */
export async function runRounds(
  first: Plan,
  utterance: Utterance,
  deps: RoundDeps,
  signal: AbortSignal,
  onPlan: (plan: Plan, round: number) => void = () => {},
): Promise<readonly Plan[]> {
  const { desktop, apps, browser, sessions = NO_SESSIONS, router, executor } = deps;
  const wait = deps.waitForPage ?? waitForPageChange;
  const done: Plan[] = [];
  const history: string[] = [];
  let plan = first;
  for (let round = 1; ; round++) {
    const pageBefore = plan.continues
      ? await focusedPageElements(desktop, browser, signal)
      : undefined;
    onPlan(plan, round);
    await executor.execute(plan, signal);
    done.push(plan);
    history.push(...plan.steps.map((step) => executor.describe(step)));
    if (!plan.continues || round >= MAX_ROUNDS) return done;
    await wait(desktop, browser, pageBefore, signal);
    const next = await router.resolve(utterance, {
      snapshot: lazySnapshot(desktop.wm, signal),
      apps,
      browser,
      sessions,
      signal,
      history: [...history],
      ...(plan.remaining ? { remaining: plan.remaining } : {}),
    });
    if (next.kind !== "plan" || sameSteps(next.plan, plan)) return done;
    plan = next.plan;
  }
}
