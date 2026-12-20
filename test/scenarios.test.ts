/**
 * Scenario tests: the real round loop, executor, handlers, rules and view code against a scripted
 * world, with a scripted planner standing in for the model. test/integration/agent.test.ts runs
 * the same worlds with the real Ollama planner.
 */
import { describe, expect, it, vi } from "vitest";
import type { Step } from "../src/actions/schema.ts";
import type { PlannerReply } from "../src/intent/planner.ts";
import { daemonFor, type Policy, runScenario, scriptedPlanner } from "./scenarios/harness.ts";
import { videosFor, World } from "./scenarios/world.ts";

// Never open anything real: open_url falls back to xdg-open without a connected browser.
vi.mock("../src/util/process.ts", async (original) => ({
  ...(await original<typeof import("../src/util/process.ts")>()),
  launchDetached: vi.fn(),
}));
// The daemon waits for real pages to settle between rounds; the world changes at once.
vi.mock("../src/browser/actions.ts", async (original) => ({
  ...(await original<typeof import("../src/browser/actions.ts")>()),
  waitForPageChange: async () => {},
}));

const search = (query: string): Step => ({
  action: "open_url",
  url: `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`,
  new_tab: false,
});

/** The number of the first video listed on a results page, from the view text. */
function firstVideo(view: string): number | undefined {
  const ref = /\[(\d+)\] link "(?:(?:Best of|Live) [^"]+|[^"]+ for Studying[^"]*)"/.exec(view)?.[1];
  return ref === undefined ? undefined : Number(ref);
}

/** A sensible agent for "play X on youtube": search, open a video, make sure it plays. */
const youtube =
  (query: string): Policy =>
  ({ view }): PlannerReply => {
    if (view.includes("media: playing"))
      return {
        check: "the video is playing",
        steps: [],
        finish: { success: true, reason: "playing" },
      };
    if (view.includes("media: paused"))
      return {
        check: "the video is open but paused",
        steps: [{ action: "media", op: "play" }],
        finish: { success: true, reason: "pressed play" },
      };
    const video = firstVideo(view);
    if (video)
      return {
        check: "the results are listed",
        steps: [{ action: "click", ref: video }],
        finish: { success: true, reason: "opened the video" },
      };
    return { steps: [search(query)], next: "click the first video" };
  };

describe("scenario: play something on YouTube", () => {
  it("searches (a rule), opens a video, sees it paused, plays it, and checks it plays", async () => {
    const world = new World();
    const planner = scriptedPlanner(world, youtube("jazz"));
    const { first, result } = await runScenario(world, "play some jazz on youtube", planner);
    expect(first.kind === "plan" && first.plan.origin).toBe("rule");
    expect(result?.outcome, world.log.join("\n")).toBe("done");
    expect(world.playing).toBe(true);
    expect(world.page.title).toBe(`${videosFor("jazz")[0]} - YouTube`);
    // the rule's search → click (finish, checked) → key k (finish, checked) → confirmed
    expect(planner.turns.map((t) => t.verify)).toEqual([false, true, true]);
    expect(result?.rounds.map((r) => r.steps.join(", "))).toEqual([
      "open https://www.youtube.com/results?search_query=jazz",
      `click link "${videosFor("jazz")[0]}"`,
      "play",
      "",
    ]);
  });

  it("does the same when the planner starts it (a compound request)", async () => {
    const world = new World();
    const planner = scriptedPlanner(world, youtube("jazz"));
    const text = "open firefox and play some jazz on youtube";
    const { first, result } = await runScenario(world, text, planner);
    expect(first.kind === "plan" && first.plan.origin).toBe("planner");
    expect(result?.outcome).toBe("done");
    expect(world.playing).toBe(true);
    expect(planner.turns.map((t) => t.verify)).toEqual([false, false, true, true]);
  });

  it("stops one round earlier when the video plays by itself", async () => {
    const world = new World({ autoplay: true });
    const planner = scriptedPlanner(world, youtube("jazz"));
    const { result } = await runScenario(world, "play some jazz on youtube", planner);
    expect(result?.outcome).toBe("done");
    expect(world.playing).toBe(true);
    expect(planner.turns).toHaveLength(2);
  });

  it("shows the planner the results page, the history and what's left", async () => {
    const world = new World();
    const planner = scriptedPlanner(world, youtube("jazz"));
    await runScenario(world, "play some jazz on youtube", planner);
    const second = planner.turns[0];
    expect(second?.view).toMatch(new RegExp(`\\[\\d+\\] link "${videosFor("jazz")[0]}"`));
    expect(second?.view).toContain("tab 1: jazz - YouTube (youtube.com) [current]");
    expect(second?.history).toEqual([
      "did: open https://www.youtube.com/results?search_query=jazz",
    ]);
    expect(second?.remaining).toBe(
      "play the video that best matches the request, and make sure it plays",
    );
  });
});

describe("scenario: a step fails, then works", () => {
  it("retries a click that failed while the page was still drawing", async () => {
    const world = new World({ flakyClicks: 1 });
    const planner = scriptedPlanner(world, youtube("jazz"));
    const { result } = await runScenario(world, "play some jazz on youtube", planner);
    expect(result?.outcome, world.log.join("\n")).toBe("done");
    expect(world.playing).toBe(true);
    const failed = result?.rounds.find((r) => r.error);
    expect(failed?.error).toMatch(/couldn't find|did nothing/);
    // The planner heard about the failure.
    expect(planner.turns[1]?.history.at(-1)).toMatch(
      /failed: (?:couldn't find|clicking \[\d+\] did nothing)/,
    );
  });

  it("gives up when the same step keeps failing", async () => {
    const world = new World({ flakyClicks: 99 });
    const planner = scriptedPlanner(world, youtube("jazz"));
    const { result } = await runScenario(world, "play some jazz on youtube", planner);
    expect(result?.outcome).toBe("gave_up");
    expect(result?.reason).toMatch(/^failed again: (?:couldn't find|clicking \[\d+\] did nothing)/);
    expect(world.playing).toBe(false);
  });
});

describe("scenario: an impossible goal", () => {
  /** Keeps trying new searches for a video that doesn't exist. */
  const hopeful: Policy = ({ call }) => ({
    check: call > 1 ? "no results" : undefined,
    steps: [search(`zebra polka take ${call}`)],
    next: "find the zebra polka video",
  });

  it("stops at the round limit, notifies what's left, and logs it", async () => {
    const world = new World({ noResults: /zebra/ });
    const planner = scriptedPlanner(world, hopeful);
    const { run, notifications } = await daemonFor(world, planner, { max_rounds: 5 });
    const text = "find the zebra polka video and play it";
    expect(await run(text)).toBe("gave up: not done after 5 rounds");
    expect(planner.turns).toHaveLength(5);
    expect(notifications).toEqual([
      `voxwm: couldn't finish: "${text}": not done after 5 rounds. Left to do: find the zebra polka video. Say "keep going" to try again.`,
    ]);
  });

  it("stops on no progress: the same steps on the same screen", async () => {
    const world = new World({ noResults: /zebra/ });
    const planner = scriptedPlanner(world, () => ({
      steps: [{ action: "scroll", direction: "down" }],
      next: "find the video",
    }));
    const { result } = await runScenario(world, "find the zebra polka on this page", planner);
    expect(result?.outcome).toBe("gave_up");
    expect(result?.reason).toMatch(/no progress/);
    expect(planner.turns).toHaveLength(3); // round 1 has no view to compare; 2 is seen again in 3
  });

  it("stops when the planner says it can't be done", async () => {
    const world = new World({ noResults: /zebra/ });
    const planner = scriptedPlanner(world, ({ call }) =>
      call === 1
        ? { steps: [search("zebra polka")], next: "click the video" }
        : {
            check: "no results",
            steps: [],
            finish: { success: false, reason: "YouTube has no zebra polka video." },
          },
    );
    const { run, notifications } = await daemonFor(world, planner);
    expect(await run("play the zebra polka on youtube")).toBe(
      "failed: YouTube has no zebra polka video",
    );
    expect(notifications[0]).toContain("YouTube has no zebra polka video. Left to do");
    expect(notifications[0]).not.toContain("..");
  });
});

describe("scenario: keep going", () => {
  it("resumes an unfinished request from where it stopped", async () => {
    const world = new World();
    const planner = scriptedPlanner(world, youtube("jazz"));
    const { run, notifications } = await daemonFor(world, planner, { max_rounds: 2 });
    expect(await run("play some jazz on youtube")).toBe("gave up: not done after 2 rounds");
    expect(world.playing).toBe(false);
    expect(notifications).toHaveLength(1);

    expect(await run("keep going")).toBe("done: play");
    expect(world.playing).toBe(true);
    // The resumed planner saw what was already done.
    const resumed = planner.turns[1];
    expect(resumed?.utterance.raw).toBe("play some jazz on youtube");
    expect(resumed?.history).toEqual([
      "did: open https://www.youtube.com/results?search_query=jazz",
      `saw: the results are listed; did: click link "${videosFor("jazz")[0]}"`,
    ]);
    expect(await run("keep going")).toBe("nothing to continue");
  });

  it("forgets the unfinished request once another command runs", async () => {
    const world = new World();
    const planner = scriptedPlanner(world, youtube("jazz"));
    const { run } = await daemonFor(world, planner, { max_rounds: 1 });
    expect(await run("play some jazz on youtube")).toMatch(/^gave up/);
    expect(await run("go back")).toMatch(/^done/);
    expect(await run("continue")).toBe("nothing to continue");
  });

  it("forgets it after resume_ms", async () => {
    const world = new World();
    const planner = scriptedPlanner(world, youtube("jazz"));
    const { run } = await daemonFor(world, planner, { max_rounds: 1, resume_ms: 1 });
    expect(await run("play some jazz on youtube")).toMatch(/^gave up/);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await run("keep going")).toBe("nothing to continue");
  });
});

describe("scenario: stop", () => {
  it('"stop" aborts a running request, and "keep going" picks it up again', async () => {
    const world = new World();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const policy = youtube("jazz");
    const planner = scriptedPlanner(world, async (turn) => {
      if (turn.call === 2) await held; // the model is thinking…
      return policy(turn);
    });
    const { run } = await daemonFor(world, planner);
    const pending = run("play some jazz on youtube");
    await vi.waitFor(() => expect(planner.turns).toHaveLength(2));
    expect(await run("cancel that")).toBe("stopped");
    expect(await pending).toBe("cancelled");
    release();
    expect(world.playing).toBe(false);
    expect(await run("keep going")).toMatch(/^done/);
    expect(world.playing).toBe(true);
  });
});
