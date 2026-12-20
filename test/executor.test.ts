import { describe, expect, it } from "vitest";
import { Executor, type SafetyPolicy } from "../src/actions/executor.ts";
import { actionHandlers } from "../src/actions/handlers.ts";
import type { Plan, PlanOrigin, Step } from "../src/actions/schema.ts";
import { CancelledError } from "../src/core/types.ts";
import type { ElementLocator } from "../src/vision/locator.ts";
import { fakeApps, fakeDesktop, windowInfo } from "./helpers.ts";

const policy: SafetyPolicy = { confirm: "risky", terminals: ["kitty"] };

function setup(
  options: { answer?: boolean; focusedApp?: string; locate?: ElementLocator["locate"] } = {},
) {
  const { desktop, calls } = fakeDesktop([
    windowInfo({ id: 5, app: options.focusedApp ?? "firefox", focused: true }),
    windowInfo({ id: 6, app: "kitty", title: "shell" }),
  ]);
  const { apps, launched } = fakeApps();
  const questions: string[] = [];
  const executor = new Executor({
    desktop,
    apps,
    locator: { locate: options.locate ?? (async () => ({ x: 10, y: 20 })) },
    handlers: actionHandlers,
    policy,
    confirm: async (question) => {
      questions.push(question);
      calls.push(`asked: ${question}`);
      return options.answer ?? true;
    },
  });
  const run = (origin: PlanOrigin, ...steps: Step[]) => {
    const plan: Plan = { steps, origin, request: "test" };
    return executor.execute(plan, new AbortController().signal);
  };
  return { run, calls, questions, launched, executor };
}

describe("Executor", () => {
  it("runs safe steps in order without asking", async () => {
    const { run, calls, launched } = setup();
    await run(
      "planner",
      { action: "focus_workspace", workspace: 2 },
      { action: "key", combos: ["ctrl+t"] },
      { action: "type", text: "hello" },
      { action: "launch", app: "Firefox" },
      { action: "focus_window", query: "kitty" },
    );
    expect(calls).toEqual([
      "wm: workspace number 2",
      "key: ctrl+t",
      "type: hello",
      "wm: [con_id=6] focus",
    ]);
    expect(launched).toEqual(["Firefox"]);
  });

  it("asks before closing a window, even for a spoken rule", async () => {
    const { run, calls } = setup();
    await run("rule", { action: "window", op: "close" });
    expect(calls).toEqual(["asked: close the window?", "wm: kill"]);
  });

  it("stops the plan when the user says no", async () => {
    const { run, calls } = setup({ answer: false });
    await expect(
      run(
        "planner",
        { action: "window", op: "close" },
        { action: "focus_workspace", workspace: 1 },
      ),
    ).rejects.toBeInstanceOf(CancelledError);
    expect(calls).toEqual(["asked: close the window?"]);
  });

  it("asks before a planned Enter or destructive shortcut, not a spoken one", async () => {
    const planned = setup();
    await planned.run("planner", { action: "type", text: "rm -rf build", submit: true });
    expect(planned.questions).toHaveLength(1);

    const spoken = setup();
    await spoken.run("rule", { action: "type", text: "hello", submit: true });
    await spoken.run("planner", { action: "key", combos: ["ctrl+t"] });
    expect(spoken.questions).toHaveLength(0);

    const destructive = setup();
    await destructive.run("planner", { action: "key", combos: ["ctrl+w"] });
    await destructive.run("planner", { action: "key", combos: ["super+shift+q"] });
    expect(destructive.questions).toHaveLength(2);
  });

  it("asks before Enter in a terminal even when spoken", async () => {
    const { run, questions } = setup({ focusedApp: "kitty" });
    await run("rule", { action: "key", combos: ["Return"] });
    expect(questions).toHaveLength(1);
  });

  it("moves the pointer before asking about a planned click", async () => {
    const { run, calls } = setup();
    await run("planner", { action: "click", target: "Sign in" });
    expect(calls).toEqual(["move: 10,20", "asked: click Sign in here?", "click: left x1"]);
  });

  it("fails clearly when the target is not on screen", async () => {
    const { run } = setup({ locate: async () => undefined });
    await expect(run("planner", { action: "click", target: "Nope" })).rejects.toThrow(
      /couldn't find/,
    );
  });

  it("never asks with confirm: never", async () => {
    const { desktop } = fakeDesktop([windowInfo({ app: "kitty", focused: true })]);
    const executor = new Executor({
      desktop,
      apps: fakeApps().apps,
      locator: { locate: async () => undefined },
      handlers: actionHandlers,
      policy: { ...policy, confirm: "never" },
      confirm: async () => {
        throw new Error("should not ask");
      },
    });
    await executor.execute(
      { steps: [{ action: "window", op: "close" }], origin: "planner", request: "x" },
      new AbortController().signal,
    );
  });

  it("stops between steps when aborted", async () => {
    const { desktop, calls } = fakeDesktop();
    const controller = new AbortController();
    const executor = new Executor({
      desktop,
      apps: fakeApps().apps,
      locator: { locate: async () => undefined },
      handlers: actionHandlers,
      policy,
      confirm: async () => true,
    });
    const run = executor.execute(
      {
        steps: [
          { action: "wait", ms: 200 },
          { action: "focus_workspace", workspace: 1 },
        ],
        origin: "rule",
        request: "x",
      },
      controller.signal,
    );
    setTimeout(() => controller.abort(), 20);
    await expect(run).rejects.toBeInstanceOf(Error);
    expect(calls).toEqual([]);
  });
});
