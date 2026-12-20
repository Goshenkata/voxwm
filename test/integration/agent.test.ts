/**
 * The scenario worlds of test/scenarios.test.ts with the real planner (gemma4:e4b through Ollama,
 * from config.example.yaml) instead of a scripted one. Needs Ollama with the planner model, so it
 * only runs with VOXWM_INTEGRATION=1 (`npm run test:integration`). The planner runs at
 * temperature 0, so each scenario runs once per phrasing (VOXWM_AGENT_RUNS of them, default 3,
 * at most 5); vitest's pass count is the planner's pass rate. VOXWM_AGENT_REPORT=<file> collects
 * one line per run (outcome, rounds with checks, time).
 */
import { appendFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { modelUrl } from "../../src/config/load.ts";
import type { Config } from "../../src/config/schema.ts";
import { OllamaPlanner } from "../../src/intent/planner.ts";
import { OllamaClient } from "../../src/llm/ollama.ts";
import { daemonFor, runScenario, testConfig } from "../scenarios/harness.ts";
import { World } from "../scenarios/world.ts";

vi.mock("../../src/util/process.ts", async (original) => ({
  ...(await original<typeof import("../../src/util/process.ts")>()),
  launchDetached: vi.fn(),
}));
vi.mock("../../src/browser/actions.ts", async (original) => ({
  ...(await original<typeof import("../../src/browser/actions.ts")>()),
  waitForPageChange: async () => {},
}));

const enabled = process.env.VOXWM_INTEGRATION === "1";
const RUNS = Number(process.env.VOXWM_AGENT_RUNS ?? 3);
const SYSTEM =
  "System: Arch Linux; window manager sway; shell bash; terminal kitty; browser firefox; text editor nvim";

/** Ways to say each request: the rule starts the first kind, the planner the second. */
const PLAY = [
  "play some jazz on youtube",
  "play lo-fi beats on youtube",
  "put on a youtube video about cats",
  "watch piano covers on youtube",
  "play some relaxing rain sounds on youtube",
].slice(0, RUNS);
const PLANNER_PLAY = [
  "open firefox and play some jazz on youtube",
  "go to youtube and play a cat video",
  "find a video about black holes on youtube and play it",
  "open firefox and then play some piano music on youtube",
  "play the first youtube result for cooking pasta",
].slice(0, RUNS);
const IMPOSSIBLE = [
  "play the zebra polka by the quantum yodelers on youtube",
  "go to youtube and play the zebra polka",
  "put on a youtube video about zebra polka yodeling",
  "find the quantum yodelers on youtube and play their newest song",
  "play zebra polka on youtube",
].slice(0, RUNS);

function realPlanner(config: Config, world: World): OllamaPlanner {
  return new OllamaPlanner(
    new OllamaClient(modelUrl(config.planner, config), config.ollama.keep_alive),
    {
      model: config.planner.model,
      think: config.planner.think,
      contextLength: config.planner.num_ctx,
      timeoutMs: config.planner.timeout_ms,
      windowManager: "sway",
      system: SYSTEM,
      view: world.view,
    },
  );
}

/** One line per run, to the console and to $VOXWM_AGENT_REPORT if set. */
function report(name: string, text: string, details: object): void {
  const line = `[agent] ${name} "${text}": ${JSON.stringify(details)}`;
  console.log(line);
  if (process.env.VOXWM_AGENT_REPORT) appendFileSync(process.env.VOXWM_AGENT_REPORT, `${line}\n`);
}

async function scenario(name: string, world: World, text: string, agent = {}) {
  const config = await testConfig(agent);
  const run = await runScenario(world, text, realPlanner(config, world), {
    maxRounds: config.agent.max_rounds,
    timeBudgetMs: config.agent.time_budget_ms,
  });
  const { first, result, ms } = run;
  report(name, text, {
    origin: first.kind === "plan" ? first.plan.origin : first.kind,
    outcome: result?.outcome,
    reason: result?.reason,
    rounds: result?.rounds,
    ms: Math.round(ms),
  });
  return { ...run, config, log: world.log.join("\n") };
}

describe.skipIf(!enabled)("the agent loop with the real planner", { timeout: 120_000 }, () => {
  it.each(PLAY)("plays a YouTube video and checks it plays: %j", async (text) => {
    const world = new World();
    const { result, config, log } = await scenario("play", world, text);
    expect(result?.outcome, log).toBe("done");
    expect(world.playing, log).toBe(true);
    expect(result?.rounds.length).toBeLessThanOrEqual(config.agent.max_rounds);
  });

  it.each(PLANNER_PLAY)("does it all when the planner starts it: %j", async (text) => {
    const world = new World({ url: "https://example.org/" });
    const { first, result, log } = await scenario("planner-play", world, text);
    expect(first.kind === "plan" && first.plan.origin).toBe("planner");
    expect(result?.outcome, log).toBe("done");
    expect(world.playing, log).toBe(true);
  });

  it.each(PLAY)("recovers from a click that fails once: %j", async (text) => {
    const world = new World({ flakyClicks: 1 });
    const { result, log } = await scenario("flaky", world, text);
    expect(result?.rounds.some((r) => r.error)).toBe(true);
    expect(result?.outcome, log).toBe("done");
    expect(world.playing, log).toBe(true);
  });

  it.each(IMPOSSIBLE)("stops within the limits on an impossible goal: %j", async (text) => {
    const world = new World({ noResults: /zebra|yodel/i });
    const { result, ms, config } = await scenario("impossible", world, text);
    expect(["failed", "gave_up"]).toContain(result?.outcome);
    expect(world.playing).toBe(false);
    expect(result?.rounds.length).toBeLessThanOrEqual(config.agent.max_rounds);
    expect(ms).toBeLessThan(config.agent.time_budget_ms + config.planner.timeout_ms);
  });

  it.each(PLAY)('finishes with "keep going" after running out of rounds: %j', async (text) => {
    const config = await testConfig({ max_rounds: 2 });
    const world = new World();
    const { run: say, notifications } = await daemonFor(world, realPlanner(config, world), {
      max_rounds: 2,
    });
    const first = await say(text);
    const second = await say("keep going");
    report("resume", text, { first, second, notifications, log: world.log });
    expect(first).toMatch(/^gave up/);
    expect(notifications).toHaveLength(1);
    expect(second).toMatch(/^done/);
    expect(world.playing).toBe(true);
  });
});
