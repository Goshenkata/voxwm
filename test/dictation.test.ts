import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { parseCombo } from "../src/actions/keys.ts";
import { UtteranceSegmenter } from "../src/audio/segmenter.ts";
import { FRAME_SAMPLES } from "../src/audio/types.ts";
import { EXAMPLE_CONFIG, parseConfig } from "../src/config/load.ts";
import { Handoff } from "../src/daemon/handoff.ts";
import {
  isProgram,
  type RunningProgram,
  type VoiceTargetRule,
  VoiceTargets,
} from "../src/integrations/dictation.ts";
import { toUtterance } from "../src/intent/normalize.ts";
import { fakeDesktop, windowInfo } from "./helpers.ts";

const key = (text: string) => {
  const combo = parseCombo(text);
  if (!combo) throw new Error(text);
  return combo;
};
const signal = () => new AbortController().signal;

const claudeCode: VoiceTargetRule = {
  name: "Claude Code",
  terminalPrograms: ["claude"],
  trigger: { hold: key("space") },
  after: [],
  cancel: [key("Escape")],
};
const claudeDesktop: VoiceTargetRule = {
  name: "Claude Desktop",
  apps: ["com.anthropic.Claude"],
  trigger: { toggle: [key("ctrl+shift+d")] },
  after: [key("Return")],
  cancel: [key("Escape")],
};
const inspector = (program: RunningProgram | undefined) => ({ program: async () => program });

describe("command word", () => {
  it("marks and strips it", () => {
    expect(toUtterance("Computer, go to workspace 2.", ["computer"])).toEqual({
      raw: "go to workspace 2.",
      text: "go to workspace 2",
      addressed: true,
    });
  });

  it("leaves other speech alone", () => {
    expect(toUtterance("Computers are fast.", ["computer"]).addressed).toBeUndefined();
  });
});

describe("voice targets", () => {
  const terminal = windowInfo({ id: 2, app: "kitty", title: "claude", focused: true });

  it("finds a chat app by its window", async () => {
    const targets = new VoiceTargets([claudeCode, claudeDesktop], []);
    const desktop = windowInfo({ id: 1, app: "com.anthropic.Claude", title: "Claude" });
    expect((await targets.voiceTarget(desktop, signal()))?.name).toBe("Claude Desktop");
  });

  it("finds a chat program running in a terminal", async () => {
    const running = new VoiceTargets(
      [claudeCode],
      [inspector({ argv: ["/home/u/.local/bin/claude"] })],
    );
    expect((await running.voiceTarget(terminal, signal()))?.name).toBe("Claude Code");
    const atPrompt = new VoiceTargets([claudeCode], [inspector(undefined)]);
    expect(await atPrompt.voiceTarget(terminal, signal())).toBeUndefined();
  });

  it("ignores other windows", async () => {
    const targets = new VoiceTargets([claudeCode, claudeDesktop], [inspector({ argv: ["nvim"] })]);
    expect(
      await targets.voiceTarget(windowInfo({ id: 3, app: "firefox", title: "x" }), signal()),
    ).toBeUndefined();
    expect(await targets.voiceTarget(terminal, signal())).toBeUndefined();
  });

  it("recognises programs by what was typed or their command line", () => {
    expect(isProgram({ argv: ["bash"], typed: "./claude --resume" }, ["claude"])).toBe(true);
    expect(isProgram({ argv: ["/usr/bin/claude"] }, ["claude"])).toBe(true);
    expect(isProgram({ argv: ["nvim", "claude.md"], typed: "nvim claude.md" }, ["claude"])).toBe(
      false,
    );
  });
});

describe("hand-off", () => {
  it("holds push-to-talk while you speak and lets go to send", async () => {
    const { desktop, calls } = fakeDesktop();
    const handoff = new Handoff(claudeCode, desktop.keyboard);
    await handoff.start();
    await handoff.finish();
    await handoff.finish(); // a second stop does nothing
    expect(calls).toEqual(["hold: space", "release: space"]);
  });

  it("lets go and cancels when it was a command", async () => {
    const { desktop, calls } = fakeDesktop();
    const handoff = new Handoff(claudeCode, desktop.keyboard);
    await handoff.start();
    await handoff.cancel();
    expect(calls).toEqual(["hold: space", "release: space", "key: Escape"]);
  });

  it("presses a toggle to start and stop, then the keys after", async () => {
    const { desktop, calls } = fakeDesktop();
    const handoff = new Handoff(claudeDesktop, desktop.keyboard);
    await handoff.start();
    await handoff.finish();
    expect(calls).toEqual(["key: ctrl+shift+d", "key: ctrl+shift+d", "key: Return"]);
  });

  it("waits afterDelayMs before pressing after keys when configured", async () => {
    const { desktop, calls } = fakeDesktop();
    const delays: number[] = [];
    const handoff = new Handoff(
      { ...claudeDesktop, afterDelayMs: 350 },
      desktop.keyboard,
      async (ms) => {
        delays.push(ms);
        calls.push(`wait: ${ms}`);
      },
    );
    await handoff.start();
    await handoff.finish();
    expect(delays).toEqual([350]);
    expect(calls).toEqual(["key: ctrl+shift+d", "key: ctrl+shift+d", "wait: 350", "key: Return"]);
  });

  it("cancels a toggle without stopping it first", async () => {
    const { desktop, calls } = fakeDesktop();
    const handoff = new Handoff(claudeDesktop, desktop.keyboard);
    await handoff.start();
    await handoff.cancel();
    expect(calls).toEqual(["key: ctrl+shift+d", "key: Escape"]);
  });

  it("stops a toggle first and waits cancelDelayMs before pressing cancel keys when cancelAfterStop is set", async () => {
    const { desktop, calls } = fakeDesktop();
    const handoff = new Handoff(
      {
        ...claudeDesktop,
        cancelAfterStop: true,
        cancelDelayMs: 600,
        cancel: [key("ctrl+a"), key("BackSpace")],
      },
      desktop.keyboard,
      async (ms) => {
        calls.push(`wait: ${ms}`);
      },
    );
    await handoff.start();
    await handoff.cancel();
    expect(calls).toEqual([
      "key: ctrl+shift+d",
      "key: ctrl+shift+d",
      "wait: 600",
      "key: ctrl+a BackSpace",
      "wait: 100",
    ]);
  });

  it("abandons a noise by stopping, without the cancel keys", async () => {
    const toggle = fakeDesktop();
    const a = new Handoff(claudeDesktop, toggle.desktop.keyboard);
    await a.start();
    await a.abandon();
    expect(toggle.calls).toEqual(["key: ctrl+shift+d", "key: ctrl+shift+d"]);
    const hold = fakeDesktop();
    const b = new Handoff(claudeCode, hold.desktop.keyboard);
    await b.start();
    await b.abandon();
    expect(hold.calls).toEqual(["hold: space", "release: space"]);
  });

  it("signals done only once it has ended, whichever way", async () => {
    for (const end of ["finish", "cancel", "abandon"] as const) {
      const { desktop } = fakeDesktop();
      const handoff = new Handoff(claudeDesktop, desktop.keyboard);
      let done = false;
      void handoff.done.then(() => {
        done = true;
      });
      await handoff.start();
      await Promise.resolve();
      expect(done).toBe(false);
      await handoff[end]();
      await Promise.resolve();
      expect(done).toBe(true);
    }
  });
});

describe("quiet targets", () => {
  it("press nothing: voxwm just stays out of the way", async () => {
    const { desktop, calls } = fakeDesktop();
    const handoff = new Handoff(
      { name: "Claude Desktop", after: [], cancel: [] },
      desktop.keyboard,
    );
    await handoff.start();
    await handoff.finish();
    await handoff.cancel();
    expect(calls).toEqual([]);
  });

  it("are done at once, so the next hand-off never waits on them", async () => {
    const { desktop } = fakeDesktop();
    const handoff = new Handoff({ name: "quiet", after: [], cancel: [] }, desktop.keyboard);
    await expect(handoff.done).resolves.toBeUndefined();
  });
});

describe("dictation settings", () => {
  const base = () => parse(readFileSync(EXAMPLE_CONFIG, "utf8")) as Record<string, unknown>;

  it("defaults to Claude Code, Claude Desktop, Antigravity CLI and Antigravity Desktop targets", () => {
    const { dictation } = parseConfig({ ...base(), dictation: undefined });
    expect(dictation.targets).toEqual([
      {
        name: "Claude Code",
        terminal_programs: ["claude"],
        toggle: "alt+k",
        after: [],
        cancel: ["Escape"],
      },
      {
        name: "Claude Desktop",
        apps: ["com.anthropic.Claude"],
        toggle: "ctrl+d",
        after: ["Return"],
        cancel: ["Escape"],
      },
      {
        name: "Antigravity CLI",
        terminal_programs: ["agy"],
        toggle: "F5",
        after: ["Return"],
        after_delay_ms: 1_000,
        cancel: ["Escape"],
      },
      {
        name: "Antigravity",
        apps: ["antigravity-app", "antigravity"],
        toggle: "ctrl+m",
        after: ["Return"],
        cancel_after_stop: true,
        cancel_delay_ms: 600,
        cancel: ["ctrl+a", "BackSpace"],
      },
    ]);
  });

  it("refuses a target with both triggers, no windows, or a bad key", () => {
    const ok = (target: object) => {
      try {
        parseConfig({ ...base(), dictation: { targets: [target] } });
        return true;
      } catch {
        return false;
      }
    };
    expect(ok({ name: "x", apps: ["a"], hold: "space", toggle: "f9" })).toBe(false);
    expect(ok({ name: "x" })).toBe(false);
    expect(ok({ name: "x", apps: ["a"], hold: "hyper+banana" })).toBe(false);
    expect(ok({ name: "x", apps: ["a"], toggle: "ctrl+alt+d" })).toBe(true);
  });
});

describe("longer pauses while handed off", () => {
  const frame = new Float32Array(FRAME_SAMPLES);
  const feed = (s: UtteranceSegmenter, probability: number, count: number) =>
    Array.from({ length: count }, () => s.push(frame, probability)).flat();

  it("waits for the dictation pause instead of the command pause", () => {
    const s = new UtteranceSegmenter({
      threshold: 0.5,
      minSpeechMs: 64,
      minSilenceMs: 320,
      preRollMs: 0,
      postRollMs: 0,
      maxUtteranceMs: 10_000,
    });
    feed(s, 0.9, 10);
    s.setEndpointing({ minSilenceMs: 1_280 });
    expect(feed(s, 0, 20).some((e) => e.type === "utterance")).toBe(false); // 640 ms of silence
    expect(feed(s, 0, 30).some((e) => e.type === "utterance")).toBe(true);
    s.setEndpointing();
    feed(s, 0.9, 10);
    expect(feed(s, 0, 12).some((e) => e.type === "utterance")).toBe(true);
  });
});
