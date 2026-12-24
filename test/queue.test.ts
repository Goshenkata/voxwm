import { readFile } from "node:fs/promises";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { Executor } from "../src/actions/executor.ts";
import { actionHandlers } from "../src/actions/handlers.ts";
import type { AudioSource } from "../src/audio/types.ts";
import { EXAMPLE_CONFIG, parseConfig } from "../src/config/load.ts";
import type { Config } from "../src/config/schema.ts";
import { VoxDaemon } from "../src/daemon/daemon.ts";
import { FragmentResolver } from "../src/intent/fragments.ts";
import { IntentRouter } from "../src/intent/router.ts";
import { BUILTIN_RULES, RuleResolver } from "../src/intent/rules.ts";
import type { Intent, ResolveContext, Resolver, Utterance } from "../src/intent/types.ts";
import { SilentNotifier } from "../src/ui/notifier.ts";
import { fakeApps, fakeBrowser, fakeDesktop, fakeSessions } from "./helpers.ts";

async function testConfig(queueSize = 2, queueTtlMs = 8_000): Promise<Config> {
  const raw = parse(await readFile(EXAMPLE_CONFIG, "utf8")) as Record<string, unknown>;
  const agent = (raw.agent ?? {}) as Record<string, unknown>;
  return parseConfig({
    ...raw,
    agent: { ...agent, queue_size: queueSize, queue_ttl_ms: queueTtlMs },
    safety: { confirm: "never" },
    ui: { notify: false },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTestDaemon(
  config: Config,
  resolver: Resolver,
  desktopEnv = fakeDesktop([]),
): VoxDaemon {
  const { desktop } = desktopEnv;
  const { apps } = fakeApps();
  const { browser } = fakeBrowser();
  const { sessions } = fakeSessions();
  const audio: AudioSource = {
    open: () => ({
      frames: (async function* () {})(),
      close: async () => {},
    }),
  };
  return new VoxDaemon({
    config,
    desktop,
    audio,
    vad: { probability: async () => 0, reset: () => {} },
    transcriber: { transcribe: async () => "" },
    router: new IntentRouter([new RuleResolver(BUILTIN_RULES), resolver]),
    voice: { voiceTarget: async () => undefined },
    apps,
    browser,
    sessions,
    notifier: new SilentNotifier(),
    log: pino({ level: "silent" }),
    createExecutor: (confirm) =>
      new Executor({
        desktop,
        apps,
        locator: { locate: async () => undefined },
        browser,
        sessions,
        handlers: actionHandlers,
        policy: config.safety,
        confirm,
        notify: () => {},
      }),
  });
}

describe("daemon command queue", () => {
  it("runs utterances spoken while busy in FIFO order and passes updated memory", async () => {
    const config = await testConfig(2);
    const desktop = fakeDesktop([]);
    const gate = deferred<void>();
    const order: string[] = [];
    const seenHistory: Record<string, readonly string[] | undefined> = {};

    const resolver: Resolver = {
      name: "planner",
      async resolve(utterance: Utterance, ctx: ResolveContext): Promise<Intent> {
        order.push(`start:${utterance.text}`);
        seenHistory[utterance.text] = ctx.recentHistory;
        if (utterance.text === "slow task") {
          await gate.promise;
        }
        order.push(`end:${utterance.text}`);
        return {
          kind: "plan",
          plan: {
            origin: "planner",
            request: utterance.raw,
            steps: [
              { action: "focus_workspace", workspace: utterance.text === "slow task" ? 1 : 2 },
            ],
            finish: { success: true, reason: "ok" },
          },
        };
      },
    };

    const daemon = createTestDaemon(config, resolver, desktop);
    const p1 = daemon.handle({ cmd: "run", text: "slow task" });
    // Let p1 enter resolver so #job is active.
    await Promise.resolve();
    const p2 = daemon.handle({ cmd: "run", text: "follow up one" });
    const p3 = daemon.handle({ cmd: "run", text: "go to workspace 3" });
    expect(order).toEqual(["start:slow task"]);

    gate.resolve();
    expect(await p1).toBe("done: workspace 1");
    expect(await p2).toBe("done: workspace 2");
    expect(await p3).toBe("done: workspace 3");

    expect(order).toEqual([
      "start:slow task",
      "end:slow task",
      "start:follow up one",
      "end:follow up one",
    ]);
    expect(desktop.calls).toEqual([
      "wm: workspace number 1",
      "wm: workspace number 2",
      "wm: workspace number 3",
    ]);
    // Queued follow-up sees the just-finished command in short-term memory.
    expect(seenHistory["follow up one"]?.[0]).toContain('"slow task"');
  });

  it("drops utterances immediately when agent.queue_size is 0", async () => {
    const config = await testConfig(0);
    const gate = deferred<void>();
    const resolver: Resolver = {
      name: "planner",
      async resolve(utterance): Promise<Intent> {
        await gate.promise;
        return { kind: "ignore", reason: utterance.text };
      },
    };
    const daemon = createTestDaemon(config, resolver);
    const p1 = daemon.handle({ cmd: "run", text: "slow task" });
    await Promise.resolve();
    expect(await daemon.handle({ cmd: "run", text: "go to workspace 2" })).toBe("busy");
    gate.resolve();
    await p1;
  });

  it('aborts the running command and clears queued commands on "stop"', async () => {
    const config = await testConfig(2);
    const desktop = fakeDesktop([]);
    const started = deferred<void>();
    const resolver: Resolver = {
      name: "planner",
      async resolve(_utterance, ctx): Promise<Intent> {
        started.resolve();
        await new Promise<void>((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        });
        return { kind: "ignore", reason: "never" };
      },
    };

    const daemon = createTestDaemon(config, resolver, desktop);
    const p1 = daemon.handle({ cmd: "run", text: "slow task" });
    await started.promise;
    const p2 = daemon.handle({ cmd: "run", text: "go to workspace 4" });

    expect(await daemon.handle({ cmd: "run", text: "stop" })).toBe("stopped");
    expect(await p1).toBe("cancelled");
    expect(await p2).toBe("cancelled");
    expect(desktop.calls).toEqual([]);
  });

  it("still runs queued commands after the active command fails", async () => {
    const config = await testConfig(2);
    const desktop = fakeDesktop([]);
    const gate = deferred<void>();
    const resolver: Resolver = {
      name: "planner",
      async resolve(utterance): Promise<Intent> {
        await gate.promise;
        throw new Error(`boom: ${utterance.text}`);
      },
    };

    const daemon = createTestDaemon(config, resolver, desktop);
    const p1 = daemon.handle({ cmd: "run", text: "broken command" });
    await Promise.resolve();
    const p2 = daemon.handle({ cmd: "run", text: "go to workspace 1" });

    gate.resolve();
    expect(await p1).toBe("failed: boom: broken command");
    expect(await p2).toBe("done: workspace 1");
    expect(desktop.calls).toEqual(["wm: workspace number 1"]);
  });

  it("cancels queued commands on shutdown", async () => {
    const config = await testConfig(2);
    const started = deferred<void>();
    const resolver: Resolver = {
      name: "planner",
      async resolve(_utterance, ctx): Promise<Intent> {
        started.resolve();
        await new Promise<void>((_resolve, reject) => {
          ctx.signal.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        });
        return { kind: "ignore", reason: "never" };
      },
    };

    const daemon = createTestDaemon(config, resolver);
    const p1 = daemon.handle({ cmd: "run", text: "slow task" });
    await started.promise;
    const p2 = daemon.handle({ cmd: "run", text: "go to workspace 2" });

    await daemon.shutdown();
    expect(await p1).toBe("cancelled");
    expect(await p2).toBe("cancelled");
  });

  it("drops stale queued commands that wait longer than queue_ttl_ms", async () => {
    const config = await testConfig(1, 30);
    const desktop = fakeDesktop([]);
    const gate = deferred<void>();
    const resolver: Resolver = {
      name: "planner",
      async resolve(): Promise<Intent> {
        await gate.promise;
        return { kind: "ignore", reason: "slow" };
      },
    };

    const daemon = createTestDaemon(config, resolver, desktop);
    const p1 = daemon.handle({ cmd: "run", text: "slow task" });
    await Promise.resolve();
    const p2 = daemon.handle({ cmd: "run", text: "go to workspace 4" });

    await new Promise((r) => setTimeout(r, 50));
    gate.resolve();
    await p1;
    expect(await p2).toBe("expired");
    expect(desktop.calls).toEqual([]);
  });

  it("makes room for the newest command when the queue is full", async () => {
    const config = await testConfig(1);
    const desktop = fakeDesktop([]);
    const gate = deferred<void>();
    const resolver: Resolver = {
      name: "planner",
      async resolve(): Promise<Intent> {
        await gate.promise;
        return { kind: "ignore", reason: "slow" };
      },
    };
    const daemon = createTestDaemon(config, resolver, desktop);
    const p1 = daemon.handle({ cmd: "run", text: "slow task" });
    await Promise.resolve();
    const p2 = daemon.handle({ cmd: "run", text: "go to workspace 1" });
    const p3 = daemon.handle({ cmd: "run", text: "go to workspace 2" });
    expect(await p2).toBe("replaced");
    // Chatter doesn't take the slot.
    expect(await daemon.handle({ cmd: "run", text: "bro" })).toBe("busy");
    gate.resolve();
    await p1;
    expect(await p3).toBe("done: workspace 2");
    expect(desktop.calls).toEqual(["wm: workspace number 2"]);
  });

  it.each([
    { text: "go to workspace 2", interrupts: true },
    { text: "find a nice wallpaper", interrupts: false },
  ])("a long request and $text: interrupts $interrupts", async ({ text, interrupts }) => {
    const base = await testConfig(1);
    const config = { ...base, agent: { ...base.agent, interrupt_after_ms: 40 } };
    const desktop = fakeDesktop([]);
    let aborted = false;
    const gate = deferred<void>();
    const resolver: Resolver = {
      name: "planner",
      async resolve(utterance, ctx): Promise<Intent> {
        if (utterance.text === "stuck task")
          await new Promise<void>((resolve, reject) => {
            void gate.promise.then(resolve);
            ctx.signal.addEventListener("abort", () => {
              aborted = true;
              reject(new DOMException("aborted", "AbortError"));
            });
          });
        return { kind: "ignore", reason: "ok" };
      },
    };
    const daemon = createTestDaemon(config, resolver, desktop);
    const p1 = daemon.handle({ cmd: "run", text: "stuck task" });
    await Promise.resolve();
    const p2 = daemon.handle({ cmd: "run", text });
    await new Promise((r) => setTimeout(r, 15));
    expect(aborted).toBe(false); // a short request gets to finish first
    await new Promise((r) => setTimeout(r, 60));
    expect(aborted).toBe(interrupts);
    gate.resolve();
    expect(await p1).toBe(interrupts ? "cancelled" : "ok");
    expect(await p2).toBe(interrupts ? "done: workspace 2" : "ok");
  });

  it("joins a command cut off by a pause", async () => {
    const config = await testConfig(1);
    const desktop = fakeDesktop([]);
    const daemon = createTestDaemon(config, new FragmentResolver(), desktop);
    expect(await daemon.handle({ cmd: "run", text: "Go to workspace." })).toMatch(/cut off/);
    expect(await daemon.handle({ cmd: "run", text: "Two." })).toBe("done: workspace 2");
    // Used up: the next words stand alone.
    expect(await daemon.handle({ cmd: "run", text: "Three." })).not.toMatch(/done/);
    expect(desktop.calls).toEqual(["wm: workspace number 2"]);
  });
});
