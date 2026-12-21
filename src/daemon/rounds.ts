/**
 * Runs a request to the end, in rounds of look → plan → act → check. A rule's plan runs once. A
 * planner's plan runs (or a rule's that only starts the request, such as opening YouTube results
 * to play something), and unless the planner said the request is finished, voxwm waits for the
 * page, looks at the desktop again and asks the planner, with what was done so far, to judge the
 * result ("check") and plan the rest. When it finishes with steps whose effect it couldn't have
 * seen (a click), one more round checks the result. It stops when the planner finishes, or gives
 * up at the round or time limit, on no progress, or after failed rounds in a row.
 */
import type { Executor } from "../actions/executor.ts";
import type { ActionName, Plan, Step } from "../actions/schema.ts";
import type { AppCatalog } from "../apps/catalog.ts";
import { focusedPageElements, waitForPageChange } from "../browser/actions.ts";
import type { BrowserServices } from "../browser/types.ts";
import { CancelledError, errorMessage } from "../core/types.ts";
import type { Desktop } from "../desktop/types.ts";
import type { DesktopView } from "../integrations/view.ts";
import type { EditorServices } from "../integrations/vscode.ts";
import { type IntentRouter, lazySnapshot } from "../intent/router.ts";
import type { Utterance } from "../intent/types.ts";
import { NO_SESSIONS } from "../sessions/registry.ts";
import type { SessionServices } from "../sessions/types.ts";

export interface RoundDeps {
  readonly desktop: Desktop;
  readonly apps: AppCatalog;
  readonly browser: BrowserServices;
  readonly sessions?: SessionServices;
  readonly editors?: EditorServices;
  readonly router: IntentRouter;
  readonly executor: Pick<Executor, "execute" | "describe">;
  /** Looks at the desktop before each later round; without it the planner looks itself. */
  readonly view?: Pick<DesktopView, "describe">;
  /** Captures a screenshot of the focused monitor for `look` steps or failure retries. */
  readonly captureScreen?: (signal: AbortSignal) => Promise<string | undefined>;
  /** Page element limit, matching BrowserIntegration so page-change checks compare equal slices. */
  readonly pageItems?: number;
  /** Recent completed/failed turns (short-term memory), forwarded to the planner on every round. */
  readonly recentHistory?: readonly string[];
  /** Waits for the page after a round; replaceable in tests. */
  readonly waitForPage?: typeof waitForPageChange;
}

export interface LoopLimits {
  /** Most rounds, the first plan included. */
  readonly maxRounds: number;
  /** No new round starts after this long, and a planner call is cut off at it. */
  readonly timeBudgetMs: number;
  /** Rounds of history the planner is shown. */
  readonly historyRounds: number;
}

export const DEFAULT_LIMITS: LoopLimits = { maxRounds: 6, timeBudgetMs: 30_000, historyRounds: 4 };

/** Failed rounds in a row before giving up. */
export const MAX_FAILED_ROUNDS = 2;

/** Longest wait for the page before a round that only checks a finish (a click shows at once). */
const CHECK_WAIT_MS = 3_000;

/** Actions whose effect the planner can't know when it plans them: a finish after one is checked. */
export const UNSEEN_EFFECT: ReadonlySet<ActionName> = new Set<ActionName>([
  "click",
  "select",
  "look",
]);
/** …and these, in a request that already took a round (keys pressed on a page). */
export const UNSEEN_EFFECT_MIDWAY: ReadonlySet<ActionName> = new Set<ActionName>([
  "key",
  "type",
  "scroll",
  "media",
  "history",
]);

/** One round as it happened, for the planner's history, the logs and "keep going". */
export interface RoundRecord {
  /** 1-based, counting resumed rounds too. */
  readonly round: number;
  /** The steps, described ("click Sign in"). */
  readonly steps: readonly string[];
  /** The planner's judgement of the round before, from what it saw. */
  readonly check?: string;
  /** Why a step failed. */
  readonly error?: string;
  /** The round checked a finish whose effect couldn't be seen before. */
  readonly verify?: boolean;
}

/**
 * done: finished with success. failed: the planner says it can't be done. gave_up: a limit, no
 * progress, repeated failures or the planner failing. stopped: cancelled, or a step not confirmed.
 */
export type LoopOutcome = "done" | "failed" | "gave_up" | "stopped";

export interface LoopResult {
  readonly outcome: LoopOutcome;
  /** In a few words: the planner's own reason, or what stopped it. */
  readonly reason: string;
  /** The plans that ran (or were tried), in order. */
  readonly plans: readonly Plan[];
  /** Every round, resumed ones included. */
  readonly rounds: readonly RoundRecord[];
  /** What the planner last said was left to do. */
  readonly remaining?: string;
}

/** An unfinished request picked up again ("keep going"). */
export interface ResumeState {
  readonly rounds: readonly RoundRecord[];
  readonly remaining?: string;
}

export interface RoundOptions {
  readonly limits?: Partial<LoopLimits>;
  /** Continue an earlier, unfinished run of the same request instead of starting from a plan. */
  readonly resume?: ResumeState;
  /** Called before each plan runs. */
  readonly onPlan?: (plan: Plan, round: number) => void;
  /** Called after each round, with how it went. */
  readonly onRound?: (record: RoundRecord) => void;
  /** Called when a step throws (not on abort/cancel). */
  readonly onStepError?: (step: Step, error: unknown, round: number) => void;
  /** Milliseconds clock; replaceable in tests. */
  readonly now?: () => number;
}

/** Whether a finish after these steps needs one more look to be believed. */
/** Strips ticking playback clocks ("media: playing 0:12 / 0:23" → "media: playing") so no-progress detection still catches loops while a video plays. */
export function progressView(view: string): string {
  return view.replace(/(media:\s+\w+)\s+\d+:\d+(?::\d+)?(?:\s*\/\s*\d+:\d+(?::\d+)?)?/g, "$1");
}

/** Steps that legitimately repeat identically across rounds (scrolling further, pressing a key again). */
const REPEATABLE_ACTIONS: ReadonlySet<ActionName> = new Set(["scroll", "key"]);
/** The numbered page lines of a view ('[12] button "Play"'), as the page control lists them. */
export function viewElements(view: string): string[] {
  return view
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^\[\d+\] /.test(line));
}

/**
 * "click [4]" → 'click link "Best of Jazz"', using the view the step was planned from: a bare
 * number means nothing once the page changes, and the history must still say what was done.
 */
export function nameRefs(description: string, elements: readonly string[]): string {
  if (elements.length === 0) return description;
  const byRef = new Map(elements.map((line) => [/^\[(\d+)\]/.exec(line)?.[1], line]));
  // Without the number: numbers change with every view, and an old one must not be reused.
  return description.replace(
    /\[(\d+)\]/g,
    (ref, n: string) => byRef.get(n)?.replace(/^\[\d+\] /, "") ?? ref,
  );
}

export function needsCheck(steps: readonly Step[], midway: boolean): boolean {
  return steps.some(
    (s) =>
      UNSEEN_EFFECT.has(s.action) ||
      (s.action === "type" && s.ref !== undefined && s.submit === true) ||
      (midway && UNSEEN_EFFECT_MIDWAY.has(s.action)),
  );
}

/**
 * The last rounds as lines for the planner: "did: …; failed: …". Its own earlier checks are left
 * out: the small model copied them ("still on the results page") instead of reading the page now.
 */
export function historyLines(rounds: readonly RoundRecord[], keep: number): string[] {
  return rounds.slice(-keep).map((r) => {
    const line = [
      r.steps.length ? `did: ${r.steps.join(", ")}` : "did nothing",
      ...(r.error ? [`failed: ${r.error}`] : []),
    ].join("; ");
    return line.length > 400 ? `${line.slice(0, 399)}…` : line;
  });
}

/** Runs `first` (or, resuming, starts by asking the planner) until the request is done or not. */
export async function runRounds(
  first: Plan | undefined,
  utterance: Utterance,
  deps: RoundDeps,
  signal: AbortSignal,
  options: RoundOptions = {},
): Promise<LoopResult> {
  const { desktop, apps, browser, sessions = NO_SESSIONS, editors, router, executor } = deps;
  const onPlan = options.onPlan ?? (() => {});
  // A fixed command runs once, as it always did: its failures and cancels are the caller's. One
  // that only starts a request (continues) goes on like a planner's.
  if (first && first.origin !== "planner" && !first.continues) {
    onPlan(first, 1);
    await executor.execute(first, signal, {
      onStepError: (step, error) => options.onStepError?.(step, error, 1),
    });
    const steps = first.steps.map((s) => executor.describe(s));
    return { outcome: "done", reason: "done", plans: [first], rounds: [{ round: 1, steps }] };
  }

  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const wait = deps.waitForPage ?? waitForPageChange;
  const now = options.now ?? (() => performance.now());
  const started = now();
  const rounds: RoundRecord[] = [...(options.resume?.rounds ?? [])];
  const plans: Plan[] = [];
  /** View and steps of rounds that ran without failing: the same pair again is no progress. */
  const seen = new Set<string>();
  /** Non-empty steps from the previous successful round, to catch identical retries even when the view ticks. */
  let lastStepsKey: string | undefined;
  let remaining = options.resume?.remaining;
  let failures = 0;
  let verify = false;
  let wantScreen = false;
  let plan = first;
  const outOfTime = () => now() - started >= limits.timeBudgetMs;
  const notDone = () => `not done after ${Math.round(limits.timeBudgetMs / 1000)} s`;
  const result = (outcome: LoopOutcome, reason: string): LoopResult => ({
    outcome,
    reason,
    plans,
    rounds,
    ...(remaining ? { remaining } : {}),
  });

  /** Numbered page lines of the view the current plan was made from (empty for a first plan). */
  let planElements: string[] = [];
  try {
    for (let round = 1; ; round++) {
      signal.throwIfAborted();
      let key: string | undefined;
      if (!plan) {
        planElements = [];
        if (round > limits.maxRounds)
          return result("gave_up", `not done after ${limits.maxRounds} rounds`);
        if (outOfTime()) return result("gave_up", notDone());
        const snapshot = lazySnapshot(desktop.wm, signal);
        const view = deps.view ? await deps.view.describe(await snapshot(), signal) : undefined;
        const screenImage =
          wantScreen && deps.captureScreen
            ? await deps.captureScreen(signal).catch(() => undefined)
            : undefined;
        wantScreen = false;
        const left = limits.timeBudgetMs - (now() - started);
        const intent = await router.resolve(utterance, {
          snapshot,
          apps,
          browser,
          sessions,
          ...(editors ? { editors } : {}),
          signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.ceil(left)))]),
          history: historyLines(rounds, limits.historyRounds),
          ...(deps.recentHistory?.length ? { recentHistory: deps.recentHistory } : {}),
          ...(remaining ? { remaining } : {}),
          ...(view !== undefined ? { view } : {}),
          ...(verify ? { verify: true } : {}),
          ...(screenImage ? { screenImage } : {}),
        });
        signal.throwIfAborted();
        if (intent.kind !== "plan") return result("gave_up", "the planner had nothing to do");
        plan = intent.plan;
        if (view !== undefined) planElements = viewElements(view);
        const stepsJson = JSON.stringify(plan.steps);
        if (
          plan.steps.length > 0 &&
          stepsJson === lastStepsKey &&
          plan.steps.some((s) => !REPEATABLE_ACTIONS.has(s.action))
        ) {
          return result("gave_up", "no progress: repeated the same steps");
        }
        if (view !== undefined) {
          key = `${progressView(view)}${screenImage ? "\n[screen]" : ""}\n${stepsJson}`;
          if (seen.has(key))
            return result("gave_up", "no progress: the same steps on the same screen");
        }
      }

      const current: Plan = plan;
      plan = undefined;
      const { finish } = current;
      const askedToLook = current.steps.some((s) => s.action === "look");
      const onlyLook = askedToLook && current.steps.every((s) => s.action === "look");
      const willLook =
        !finish || askedToLook || (finish.success && needsCheck(current.steps, rounds.length > 0));
      onPlan(current, round);
      let error: string | undefined;
      let pageBefore: readonly string[] | undefined;
      if (current.steps.length > 0) {
        // Taken from the view the plan came from: listing the page again would renumber it, and
        // the plan's refs must still name the same elements when the steps run.
        if (willLook && !onlyLook)
          pageBefore = planElements.length
            ? planElements
            : await focusedPageElements(desktop, browser, signal, deps.pageItems);
        try {
          await executor.execute(current, signal, {
            onStepError: (step, error) => options.onStepError?.(step, error, round),
          });
        } catch (e) {
          if (signal.aborted || e instanceof CancelledError) throw e;
          error = errorMessage(e);
          pageBefore = undefined; // nothing to wait for
        }
      }
      plans.push(current);
      const record: RoundRecord = {
        round: rounds.length + 1,
        steps: current.steps.map((s) => nameRefs(executor.describe(s), planElements)),
        ...(current.check ? { check: current.check } : {}),
        ...(error ? { error } : {}),
        ...(verify ? { verify: true } : {}),
      };
      rounds.push(record);
      options.onRound?.(record);

      if (error) {
        if (++failures >= MAX_FAILED_ROUNDS) return result("gave_up", `failed again: ${error}`);
        lastStepsKey = undefined;
        verify = false;
        wantScreen = true;
      } else {
        failures = 0;
        if (key) seen.add(key);
        lastStepsKey = current.steps.length > 0 ? JSON.stringify(current.steps) : undefined;
        if (finish && !finish.success) return result("failed", finish.reason);
        if (finish && !willLook) return result("done", finish.reason);
        if (askedToLook) wantScreen = true;
        verify = Boolean(finish) && !onlyLook;
        remaining = finish ? undefined : (current.remaining ?? remaining);
      }
      if (!onlyLook) {
        const waitOptions = {
          ...(verify ? { timeoutMs: CHECK_WAIT_MS } : {}),
          ...(deps.pageItems !== undefined ? { limit: deps.pageItems } : {}),
        };
        await wait(desktop, browser, pageBefore, signal, waitOptions);
      }
    }
  } catch (e) {
    if (signal.aborted || e instanceof CancelledError)
      return result("stopped", signal.aborted ? "stopped" : errorMessage(e));
    return result("gave_up", outOfTime() ? notDone() : errorMessage(e));
  }
}
