/**
 * Runs requests against a World the way the daemon does: the router (rules, then a planner)
 * resolves the first plan, then the round loop runs it with the real executor and handlers, and
 * looks at the world through the real view code between rounds.
 */
import { readFile } from "node:fs/promises";
import pino from "pino";
import { parse } from "yaml";
import { Executor } from "../../src/actions/executor.ts";
import { actionHandlers } from "../../src/actions/handlers.ts";
import { EXAMPLE_CONFIG, parseConfig } from "../../src/config/load.ts";
import type { Config } from "../../src/config/schema.ts";
import { VoxDaemon } from "../../src/daemon/daemon.ts";
import { type LoopLimits, type LoopResult, runRounds } from "../../src/daemon/rounds.ts";
import { toUtterance } from "../../src/intent/normalize.ts";
import { type PlannerReply, replyIntent } from "../../src/intent/planner.ts";
import { IntentRouter, lazySnapshot } from "../../src/intent/router.ts";
import { BUILTIN_RULES, RuleResolver } from "../../src/intent/rules.ts";
import type { Intent, Resolver, Utterance } from "../../src/intent/types.ts";
import { NO_SESSIONS } from "../../src/sessions/registry.ts";
import type { Notifier } from "../../src/ui/notifier.ts";
import type { World } from "./world.ts";

/** What a scripted planner is shown each time it's asked. */
export interface Turn {
  readonly utterance: Utterance;
  /** The desktop view text, as the real planner gets it. */
  readonly view: string;
  readonly history: readonly string[];
  readonly remaining?: string;
  readonly verify: boolean;
  /** 1 for the first time this planner is asked, then 2, 3… */
  readonly call: number;
}

export type Policy = (turn: Turn) => PlannerReply | Promise<PlannerReply>;

/** A planner that answers by a policy over what it sees, mapped exactly as the real one's replies. */
export function scriptedPlanner(world: World, policy: Policy): Resolver & { turns: Turn[] } {
  const turns: Turn[] = [];
  return {
    name: "planner",
    turns,
    async resolve(utterance, context): Promise<Intent> {
      const view =
        context.view ?? (await world.view.describe(await context.snapshot(), context.signal));
      const turn: Turn = {
        utterance,
        view,
        history: context.history ?? [],
        ...(context.remaining ? { remaining: context.remaining } : {}),
        verify: Boolean(context.verify),
        call: turns.length + 1,
      };
      turns.push(turn);
      const reply = await untilAborted(Promise.resolve(policy(turn)), context.signal);
      return replyIntent(reply, utterance, turn.history.length > 0);
    },
  };
}

/** Like a real request, a slow answer gives way when the job is stopped. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    promise.then(resolve, reject);
  });
}

export function routerFor(planner: Resolver): IntentRouter {
  return new IntentRouter([new RuleResolver(BUILTIN_RULES), planner]);
}

export function executorFor(world: World): Executor {
  return new Executor({
    desktop: world.desktop,
    apps: world.apps,
    locator: { locate: async () => undefined },
    browser: world.browser,
    sessions: NO_SESSIONS,
    handlers: actionHandlers,
    policy: { confirm: "never", terminals: ["kitty"] },
    confirm: async () => true,
    notify: (title, body) => void world.log.push(`notify: ${title}: ${body}`),
    launchWaitMs: 200,
  });
}

export interface ScenarioRun {
  readonly first: Intent;
  readonly result?: LoopResult;
  readonly ms: number;
}

/** Resolves `text` and runs it to the end, as the daemon would (without the microphone). */
export async function runScenario(
  world: World,
  text: string,
  planner: Resolver,
  limits: Partial<LoopLimits> = {},
): Promise<ScenarioRun> {
  const started = performance.now();
  const signal = new AbortController().signal;
  const router = routerFor(planner);
  const utterance = toUtterance(text);
  const { desktop, apps, browser } = world;
  const first = await router.resolve(utterance, {
    snapshot: lazySnapshot(desktop.wm, signal),
    apps,
    browser,
    sessions: NO_SESSIONS,
    signal,
  });
  if (first.kind !== "plan") return { first, ms: performance.now() - started };
  const result = await runRounds(
    first.plan,
    utterance,
    {
      desktop,
      apps,
      browser,
      router,
      executor: executorFor(world),
      view: world.view,
      waitForPage: async () => {},
    },
    signal,
    { limits },
  );
  return { first, result, ms: performance.now() - started };
}

export async function testConfig(agent: Partial<Config["agent"]> = {}): Promise<Config> {
  const raw = parse(await readFile(EXAMPLE_CONFIG, "utf8"));
  const config = parseConfig({ ...raw, agent: { ...raw.agent, ...agent } });
  return { ...config, ui: { ...config.ui, notify: true } };
}

/** The real daemon over a World, with no microphone: commands arrive as `run` requests. */
export async function daemonFor(
  world: World,
  planner: Resolver,
  agent: Partial<Config["agent"]> = {},
) {
  const notifications: string[] = [];
  const notifier: Notifier = {
    notify: (summary, body) => void notifications.push(`${summary}: ${body}`),
  };
  const daemon = new VoxDaemon({
    config: await testConfig(agent),
    desktop: world.desktop,
    audio: { open: () => ({ frames: (async function* () {})(), close: async () => {} }) },
    vad: { probability: async () => 0, reset: () => {} },
    transcriber: { transcribe: async () => "" },
    router: routerFor(planner),
    voice: { voiceTarget: async () => undefined },
    apps: world.apps,
    browser: world.browser,
    sessions: NO_SESSIONS,
    view: world.view,
    notifier,
    log: pino({ level: "silent" }),
    createExecutor: () => executorFor(world),
  });
  const run = (text: string) => daemon.handle({ cmd: "run", text }) as Promise<string>;
  return { daemon, run, notifications };
}
