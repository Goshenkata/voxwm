import { describe, expect, it } from "vitest";
import { NO_MEMORY, RecentCommandMemory } from "../src/daemon/memory.ts";

describe("RecentCommandMemory", () => {
  it("keeps recent turns in chronological order, capped to maxTurns", () => {
    let now = 1_000;
    const mem = new RecentCommandMemory({ maxTurns: 2, ttlMs: 60_000, now: () => now });
    mem.record({
      request: "Open Instagram.",
      actions: ["open https://www.instagram.com"],
      outcome: "done",
      focused: 'firefox "New Tab" on Workspace 1',
    });
    now += 2_000;
    mem.record({
      request: "Click the reel icon.",
      actions: ["click reel icon"],
      outcome: "failed",
      reason: "view did not change",
      focused: 'firefox "Instagram" on Workspace 1',
    });
    now += 2_000;
    mem.record({
      request: "Click the second icon on the left.",
      actions: ["click the second icon on the left"],
      outcome: "done",
      focused: 'firefox "Instagram" on Workspace 1',
    });

    expect(mem.recent()).toEqual([
      '"Click the reel icon." (in firefox "Instagram" on Workspace 1) -> click reel icon [failed: view did not change]',
      '"Click the second icon on the left." (in firefox "Instagram" on Workspace 1) -> click the second icon on the left [done]',
    ]);
  });

  it("expires entries older than ttlMs", () => {
    let now = 1_000;
    const mem = new RecentCommandMemory({ maxTurns: 5, ttlMs: 10_000, now: () => now });
    mem.record({ request: "Old command", actions: ["workspace 1"], outcome: "done" });
    now += 15_000;
    expect(mem.recent()).toEqual([]);
  });

  it("supports disabled memory (maxTurns: 0) and NO_MEMORY", () => {
    const mem = new RecentCommandMemory({ maxTurns: 0 });
    mem.record({ request: "Open Firefox", actions: ["open Firefox"], outcome: "done" });
    expect(mem.recent()).toEqual([]);
    NO_MEMORY.record({ request: "x", actions: [], outcome: "done" });
    expect(NO_MEMORY.recent()).toEqual([]);
  });
});
