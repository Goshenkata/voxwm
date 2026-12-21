/** The round loop's own logic: finishing, checking, limits, no progress, failures, resume, abort. */
import { describe, expect, it } from "vitest";
import type { Plan, Step } from "../src/actions/schema.ts";
import {
  historyLines,
  needsCheck,
  progressView,
  type RoundDeps,
  type RoundOptions,
  runRounds,
} from "../src/daemon/rounds.ts";
import { toUtterance } from "../src/intent/normalize.ts";
import { type PlannerReply, replyIntent } from "../src/intent/planner.ts";
import { IntentRouter } from "../src/intent/router.ts";
import { BUILTIN_RULES, matchControl, RuleResolver } from "../src/intent/rules.ts";
import type { ResolveContext, Resolver } from "../src/intent/types.ts";
import { fakeApps, fakeBrowser, fakeDesktop, resolveContext } from "./helpers.ts";

const utterance = { raw: "play jazz", text: "play jazz" };
const open = (url: string): Step => ({ action: "open_url", url, new_tab: false });
const click = (target: string): Step => ({ action: "click", target });
const key = (combo: string): Step => ({ action: "key", combos: [combo] });

/** Plans as the planner makes them, from replies. */
const plan = (reply: PlannerReply, continuing = true): Plan => {
  const intent = replyIntent(reply, utterance, continuing);
  if (intent.kind !== "plan") throw new Error("not a plan");
  return intent.plan;
};

interface Setup {
  /** Replies for later rounds, in order; a function sees the context. */
  replies?: (PlannerReply | ((ctx: ResolveContext) => PlannerReply))[];
  /** Steps (by JSON) that throw when run. */
  failing?: (step: Step) => string | undefined;
  /** The view text for each look; the same text every time by default. */
  views?: string[];
}

function setup({ replies = [], failing = () => undefined, views }: Setup = {}) {
  const contexts: ResolveContext[] = [];
  const planner: Resolver = {
    name: "planner",
    resolve: async (u, ctx) => {
      contexts.push(ctx);
      const next = replies.shift();
      if (!next) return { kind: "ignore", reason: "no more replies" };
      return replyIntent(
        typeof next === "function" ? next(ctx) : next,
        u,
        Boolean(ctx.history?.length),
      );
    },
  };
  const ran: string[] = [];
  let looks = 0;
  const deps: RoundDeps = {
    desktop: fakeDesktop().desktop,
    apps: fakeApps().apps,
    browser: fakeBrowser().browser,
    router: new IntentRouter([planner]),
    executor: {
      execute: async (p: Plan) => {
        for (const step of p.steps) {
          const error = failing(step);
          if (error) throw new Error(error);
          ran.push(say(step));
        }
      },
      describe: say,
    },
    view: { describe: async () => (views ? (views[looks++] ?? "the end") : "the same view") },
    waitForPage: async () => {},
  };
  return { deps, ran, contexts };
}

function say(s: Step): string {
  if (s.action === "open_url") return `open ${s.url}`;
  if (s.action === "click") return `click ${s.target}`;
  if (s.action === "key") return `press ${s.combos.join(" ")}`;
  return s.action;
}

const run = (first: Plan | undefined, deps: RoundDeps, options: RoundOptions = {}) =>
  runRounds(first, utterance, deps, new AbortController().signal, options);

describe("planner replies", () => {
  it("a first reply without next or finish is done in one call", () => {
    const p = plan({ steps: [open("a")] }, false);
    expect(p.finish).toEqual({ success: true, reason: "done" });
    expect(p.continues).toBeUndefined();
  });

  it("a reply with next continues, with what's left", () => {
    const p = plan({ steps: [open("a")], next: "click a video" }, false);
    expect(p).toMatchObject({ continues: true, remaining: "click a video" });
    expect(p.finish).toBeUndefined();
  });

  it("an explicit finish wins over next", () => {
    const p = plan({ steps: [open("a")], next: "x", finish: { success: true, reason: "ok" } });
    expect(p.finish).toEqual({ success: true, reason: "ok" });
    expect(p.remaining).toBeUndefined();
  });

  it("when continuing, only an explicit finish ends it", () => {
    expect(plan({ steps: [key("k")] }).continues).toBe(true);
    expect(plan({ steps: [], check: "playing" })).toMatchObject({
      continues: true,
      check: "playing",
    });
  });

  it("a first reply with no steps is not a command; its reason says why", () => {
    expect(
      replyIntent(
        { steps: [], finish: { success: false, reason: "no bank app" } },
        utterance,
        false,
      ),
    ).toEqual({ kind: "ignore", reason: "no bank app" });
    expect(replyIntent({ steps: [] }, utterance, false).kind).toBe("ignore");
  });

  it("when continuing, no steps with a finish is a plan", () => {
    const p = plan({ steps: [], finish: { success: true, reason: "playing" } });
    expect(p.steps).toEqual([]);
    expect(p.finish?.success).toBe(true);
  });

  it("treats progress steps paired with finish.success=false as continuing, but preserves teardown failures", () => {
    const progress = plan(
      {
        steps: [open("https://www.instagram.com")],
        finish: { success: false, reason: "need to see the newly opened page" },
      },
      false,
    );
    expect(progress.finish).toBeUndefined();
    expect(progress.continues).toBe(true);
    expect(progress.remaining).toBe("need to see the newly opened page");

    const teardown = plan(
      {
        steps: [{ action: "close_tab", scope: "all" }],
        finish: { success: false, reason: "no results found" },
      },
      true,
    );
    expect(teardown.finish).toEqual({ success: false, reason: "no results found" });
  });
});

describe("the round loop", () => {
  it("a fixed command runs once, without asking the planner", async () => {
    const { deps, ran, contexts } = setup();
    const rule: Plan = { steps: [click("x")], origin: "rule", request: "click x" };
    const result = await run(rule, deps);
    expect(result.outcome).toBe("done");
    expect(ran).toEqual(["click x"]);
    expect(contexts).toHaveLength(0);
  });

  it("a fixed command's failure is the caller's, as before", async () => {
    const { deps } = setup({ failing: () => "boom" });
    const rule: Plan = { steps: [open("a")], origin: "rule", request: "open a" };
    await expect(run(rule, deps)).rejects.toThrow("boom");
  });

  it("a finished plan with nothing to check costs no further call", async () => {
    const { deps, contexts } = setup();
    const result = await run(plan({ steps: [open("a")] }, false), deps);
    expect(result).toMatchObject({ outcome: "done", reason: "done" });
    expect(contexts).toHaveLength(0);
  });

  it("continues with the history, what's left and a fresh view", async () => {
    const { deps, ran, contexts } = setup({
      replies: [{ check: "results", steps: [open("b")], finish: { success: true, reason: "ok" } }],
      views: ["results page"],
    });
    const result = await run(plan({ steps: [open("a")], next: "open b" }, false), deps);
    expect(result.outcome).toBe("done");
    expect(ran).toEqual(["open a", "open b"]);
    expect(contexts[0]).toMatchObject({
      history: ["did: open a"],
      remaining: "open b",
      view: "results page",
    });
    expect(contexts[0]?.verify).toBeUndefined();
    expect(result.rounds.map((r) => r.check)).toEqual([undefined, "results"]);
  });

  it("checks a finish after a click once more, and stops when the check confirms it", async () => {
    const { deps, contexts } = setup({
      replies: [{ check: "it plays", steps: [], finish: { success: true, reason: "playing" } }],
    });
    const first = plan({ steps: [click("video")], finish: { success: true, reason: "opened" } });
    const result = await run(first, deps);
    expect(result).toMatchObject({ outcome: "done", reason: "playing" });
    expect(contexts).toHaveLength(1);
    expect(contexts[0]?.verify).toBe(true);
    expect(result.rounds.at(-1)?.verify).toBe(true);
  });

  it("the check round can still act, and its own click is checked again", async () => {
    const { deps, contexts } = setup({
      replies: [
        { check: "paused", steps: [click("Play")], finish: { success: true, reason: "play" } },
        { check: "playing", steps: [], finish: { success: true, reason: "playing" } },
      ],
      views: ["paused", "playing"],
    });
    const result = await run(
      plan({ steps: [click("video")], finish: { success: true, reason: "opened" } }),
      deps,
    );
    expect(result.outcome).toBe("done");
    expect(contexts.map((c) => c.verify)).toEqual([true, true]);
  });

  it("keys need a check only in the middle of a request", () => {
    expect(needsCheck([key("k")], false)).toBe(false);
    expect(needsCheck([key("k")], true)).toBe(true);
    expect(needsCheck([click("x")], false)).toBe(true);
    expect(needsCheck([open("a")], true)).toBe(false);
  });

  it("the planner saying it can't be done ends it as failed", async () => {
    const { deps } = setup({
      replies: [{ steps: [], finish: { success: false, reason: "no such video" } }],
    });
    const result = await run(plan({ steps: [open("a")], next: "click it" }, false), deps);
    expect(result).toMatchObject({ outcome: "failed", reason: "no such video" });
  });

  it("gives up at the round limit, keeping what's left", async () => {
    const replies = Array.from({ length: 10 }, (_, i) => ({
      steps: [open(`p${i}`)],
      next: `n${i}`,
    }));
    const { deps, ran } = setup({ replies, views: Array.from({ length: 10 }, (_, i) => `v${i}`) });
    const result = await run(plan({ steps: [open("a")], next: "more" }, false), deps, {
      limits: { maxRounds: 3 },
    });
    expect(result).toMatchObject({ outcome: "gave_up", reason: "not done after 3 rounds" });
    expect(ran).toHaveLength(3);
    expect(result.remaining).toBe("n1");
  });

  it("gives up when the time budget is spent", async () => {
    let clock = 0;
    const replies = Array.from({ length: 10 }, (_, i) => () => {
      clock += 20_000;
      return { steps: [open(`p${i}`)], next: "more" };
    });
    const { deps, ran } = setup({ replies, views: Array.from({ length: 10 }, (_, i) => `v${i}`) });
    const result = await run(plan({ steps: [open("a")], next: "more" }, false), deps, {
      limits: { timeBudgetMs: 45_000 },
      now: () => clock,
    });
    expect(result).toMatchObject({ outcome: "gave_up", reason: "not done after 45 s" });
    expect(ran).toHaveLength(4); // the first plan, then rounds starting at 0, 20 and 40 s
  });

  it("stops repeating identical steps even when a media playback clock ticks forward", async () => {
    expect(progressView("  media: playing 0:12 / 0:23")).toBe("  media: playing");
    const repeat = { action: "type", text: "Rio", submit: true } as const;
    const { deps, ran } = setup({
      replies: [
        { steps: [repeat], next: "wait" },
        { steps: [repeat], next: "wait" },
        { steps: [repeat], next: "wait" },
      ],
      views: [
        "tab 1: Instagram\n  media: playing 0:04 / 0:23",
        "tab 1: Instagram\n  media: playing 0:12 / 0:23",
        "tab 1: Instagram\n  media: playing 0:20 / 0:23",
      ],
    });
    const result = await run(plan({ steps: [click("Reels")], next: "open" }, false), deps);
    expect(result.outcome).toBe("gave_up");
    expect(result.reason).toContain("no progress");
    expect(ran).toHaveLength(2);
  });

  it("cuts a slow planner call off at the time budget", async () => {
    const { deps } = setup();
    const slow: Resolver = {
      name: "planner",
      resolve: (_u, ctx) =>
        new Promise((_resolve, reject) =>
          ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true }),
        ),
    };
    const result = await run(
      plan({ steps: [open("a")], next: "x" }, false),
      {
        ...deps,
        router: new IntentRouter([slow]),
      },
      { limits: { timeBudgetMs: 600 } },
    );
    expect(result).toMatchObject({ outcome: "gave_up", reason: "not done after 1 s" });
  });

  it("waits only briefly for the page before a round that checks a finish", async () => {
    const waits: unknown[] = [];
    const { deps } = setup({
      replies: [{ steps: [], finish: { success: true, reason: "playing" } }],
    });
    const first = plan({ steps: [click("Play")], finish: { success: true, reason: "x" } });
    await run(first, { ...deps, waitForPage: async (...args) => void waits.push(args[4]) });
    expect(waits).toEqual([{ timeoutMs: 3_000 }]);
  });

  it("gives up on the same steps on the same screen", async () => {
    const same = { steps: [open("b")], next: "more" };
    const { deps, ran } = setup({ replies: [same, same, same] });
    const result = await run(plan({ steps: [open("a")], next: "more" }, false), deps);
    expect(result.outcome).toBe("gave_up");
    expect(result.reason).toMatch(/no progress/);
    expect(ran).toEqual(["open a", "open b"]);
  });

  it("the same steps on a changed screen are progress", async () => {
    const same = { steps: [key("Page_Down")], next: "more" };
    const done = { steps: [], finish: { success: true, reason: "found" } };
    const { deps } = setup({ replies: [same, same, done], views: ["v1", "v2", "v3"] });
    const result = await run(plan({ steps: [open("a")], next: "more" }, false), deps);
    expect(result.outcome).toBe("done");
  });

  it("tells the planner about a failed step and lets it retry", async () => {
    let fails = 1;
    const { deps, contexts, ran } = setup({
      failing: (s) => (s.action === "click" && fails-- > 0 ? "couldn't find it" : undefined),
      replies: [
        { steps: [click("video")], finish: { success: true, reason: "x" } },
        { steps: [], finish: { success: true, reason: "playing" } },
      ],
    });
    const first = plan({ steps: [click("video")], finish: { success: true, reason: "x" } });
    const result = await run(first, {
      ...deps,
      captureScreen: async () => "BASE64_RETRY",
    });
    expect(result.outcome).toBe("done");
    expect(contexts[0]?.history).toEqual(["did: click video; failed: couldn't find it"]);
    expect(contexts[0]?.verify).toBeUndefined(); // a failed finish is no finish
    expect(contexts[0]?.screenImage).toBe("BASE64_RETRY");
    expect(ran).toEqual(["click video"]);
  });

  it("attaches a screenshot immediately after a look step without waiting for a page change", async () => {
    const waits: unknown[] = [];
    const { deps, contexts, ran } = setup({
      replies: [
        { steps: [click("Dismiss")], finish: { success: true, reason: "closed popup" } },
        { steps: [], finish: { success: true, reason: "closed popup" } },
      ],
    });
    const first = plan({ steps: [{ action: "look" }], next: "close popup" }, false);
    const result = await run(first, {
      ...deps,
      captureScreen: async () => "BASE64_LOOK",
      waitForPage: async (...args) => void waits.push(args[4]),
    });
    expect(result.outcome).toBe("done");
    expect(contexts[0]?.screenImage).toBe("BASE64_LOOK");
    expect(contexts[0]?.verify).toBeUndefined();
    expect(ran).toEqual(["look", "click Dismiss"]);
    // Only waited after clicking Dismiss (verify), NOT after the pure `look` round.
    expect(waits).toEqual([{ timeoutMs: 3_000 }]);
  });

  it("gives up after failed rounds in a row", async () => {
    const { deps } = setup({
      failing: () => "no window",
      replies: [{ steps: [open("b")], next: "x" }],
    });
    const result = await run(plan({ steps: [open("a")], next: "x" }, false), deps);
    expect(result).toMatchObject({ outcome: "gave_up", reason: "failed again: no window" });
  });

  it("gives up, without throwing, when the planner fails", async () => {
    const { deps } = setup();
    const broken: Resolver = {
      name: "planner",
      resolve: async () => {
        throw new Error("Ollama returned 500");
      },
    };
    const result = await run(plan({ steps: [open("a")], next: "x" }, false), {
      ...deps,
      router: new IntentRouter([broken]),
    });
    expect(result).toMatchObject({ outcome: "gave_up", reason: "Ollama returned 500" });
    expect(result.rounds).toHaveLength(1);
  });

  it("resumes with the earlier rounds and what was left", async () => {
    const { deps, contexts } = setup({
      replies: [
        { steps: [key("k")], finish: { success: true, reason: "playing" } },
        { steps: [], finish: { success: true, reason: "ok" } },
      ],
    });
    const result = await run(undefined, deps, {
      resume: { rounds: [{ round: 1, steps: ["open a"] }], remaining: "press play" },
    });
    expect(result.outcome).toBe("done");
    expect(contexts[0]).toMatchObject({ history: ["did: open a"], remaining: "press play" });
    // A key in the middle of a request is checked.
    expect(contexts[1]?.verify).toBe(true);
    expect(result.rounds.map((r) => r.round)).toEqual([1, 2, 3]);
  });

  it("returns stopped, with the rounds so far, when aborted", async () => {
    const controller = new AbortController();
    const { deps } = setup({
      replies: [
        () => {
          controller.abort();
          return { steps: [open("b")], next: "x" };
        },
      ],
    });
    const result = await runRounds(
      plan({ steps: [open("a")], next: "x" }, false),
      utterance,
      deps,
      controller.signal,
    );
    expect(result.outcome).toBe("stopped");
    expect(result.rounds).toHaveLength(1);
  });

  it("shows the planner only the last rounds, as short lines without its old checks", () => {
    const rounds = [
      { round: 1, steps: ["open a"] },
      { round: 2, steps: ["click b"], check: "results", error: "not found" },
      { round: 3, steps: [], check: "nothing yet" },
    ];
    expect(historyLines(rounds, 2)).toEqual(["did: click b; failed: not found", "did nothing"]);
    expect(historyLines([{ round: 1, steps: ["x".repeat(500)] }], 1)[0]).toHaveLength(400);
  });
});

describe("YouTube rule", () => {
  const resolve = (raw: string) =>
    new RuleResolver(BUILTIN_RULES).resolve(toUtterance(raw), resolveContext());

  it.each([
    ["Play some jazz on YouTube.", "jazz"],
    ["put on a youtube video about cats", "cats"],
    ["watch lo-fi beats on youtube", "lo+fi+beats"],
  ])("%j opens the results and continues to play one", async (raw, query) => {
    const intent = await resolve(raw);
    expect(intent?.kind === "plan" && intent.plan).toMatchObject({
      steps: [{ action: "open_url", url: `https://www.youtube.com/results?search_query=${query}` }],
      origin: "rule",
      continues: true,
    });
  });

  it("searching ends at the results", async () => {
    const intent = await resolve("search for cats on youtube");
    expect(intent?.kind === "plan" && intent.plan.continues).toBeUndefined();
  });

  it("a rule's plan that continues goes on to the planner", async () => {
    const { deps, contexts } = setup({
      replies: [{ steps: [], finish: { success: true, reason: "playing" } }],
    });
    const rule: Plan = {
      steps: [open("results")],
      origin: "rule",
      request: "play jazz",
      continues: true,
      remaining: "play one",
    };
    const result = await run(rule, deps);
    expect(result.outcome).toBe("done");
    expect(contexts[0]).toMatchObject({ history: ["did: open results"], remaining: "play one" });
  });
});

describe("control words", () => {
  it.each([
    ["cancel that", "stop"],
    ["Stop it.", "stop"],
    ["keep going", undefined], // not a control word: dictation in a chat app keeps it
  ])("%j → %s", (raw, expected) => expect(matchControl(toUtterance(raw))).toBe(expected));

  it.each(["keep going", "Continue.", "carry on", "try again"])("%j resumes", async (raw) => {
    const intent = await new RuleResolver(BUILTIN_RULES).resolve(
      toUtterance(raw),
      resolveContext(),
    );
    expect(intent).toEqual({ kind: "control", command: "resume" });
  });
});
