import { describe, expect, it } from "vitest";
import {
  AppDictation,
  isProgram,
  type RunningProgram,
  TerminalProgramDictation,
} from "../src/integrations/dictation.ts";
import { DictationResolver } from "../src/intent/dictation.ts";
import { toUtterance } from "../src/intent/normalize.ts";
import { resolveContext, windowInfo } from "./helpers.ts";

const options = { submit: true };
const claudeDesktop = windowInfo({
  id: 1,
  app: "com.anthropic.Claude",
  title: "Chat — Claude",
  focused: true,
});
const terminal = windowInfo({ id: 2, app: "kitty", title: "claude", focused: true });
const inspector = (program: RunningProgram | undefined) => ({ program: async () => program });

describe("command word", () => {
  it("marks and strips it", () => {
    expect(toUtterance("Computer, go to workspace 2.", "computer")).toEqual({
      raw: "go to workspace 2.",
      text: "go to workspace 2",
      addressed: true,
    });
  });

  it("leaves other speech alone", () => {
    expect(toUtterance("Computers are fast.", "computer").addressed).toBeUndefined();
    expect(toUtterance("go to workspace 2", "computer")).toEqual({
      raw: "go to workspace 2",
      text: "go to workspace 2",
    });
  });
});

describe("dictation", () => {
  const resolver = (_focused: typeof claudeDesktop, program?: RunningProgram) => {
    const r = new DictationResolver([
      new AppDictation(["com.anthropic.Claude"], options),
      new TerminalProgramDictation([inspector(program)], ["claude"], options),
    ]);
    return r.resolve.bind(r);
  };
  const contextWith = (focused: typeof claudeDesktop) => resolveContext([focused]);

  it("types what was said into a focused chat app", async () => {
    const intent = await resolver(claudeDesktop)(
      toUtterance("Fix the failing test, please."),
      contextWith(claudeDesktop),
    );
    expect(intent).toMatchObject({
      kind: "plan",
      plan: {
        origin: "dictation",
        steps: [{ action: "type", text: "Fix the failing test, please.", submit: true }],
      },
    });
  });

  it("types into a terminal running a chat program", async () => {
    const intent = await resolver(terminal, {
      argv: ["/home/u/.local/bin/claude"],
      typed: "claude --resume",
    })(toUtterance("go to workspace 2"), contextWith(terminal));
    expect(intent).toMatchObject({ plan: { request: "to claude: go to workspace 2" } });
  });

  it("leaves commands to the other resolvers", async () => {
    const addressed = toUtterance("computer, go to workspace 2", "computer");
    expect(await resolver(claudeDesktop)(addressed, contextWith(claudeDesktop))).toBeUndefined();
    expect(
      await resolver(terminal)(toUtterance("go to workspace 2"), contextWith(terminal)),
    ).toBeUndefined();
    const firefox = windowInfo({ id: 3, app: "firefox", title: "GitHub", focused: true });
    expect(await resolver(firefox)(toUtterance("hello"), contextWith(firefox))).toBeUndefined();
  });

  it("recognises programs by what was typed or their command line", () => {
    const names = new Set(["claude"]);
    expect(isProgram({ argv: ["bash"], typed: "./claude" }, names)).toBe("claude");
    expect(isProgram({ argv: ["/usr/bin/claude", "--resume"] }, names)).toBe("claude");
    expect(
      isProgram({ argv: ["nvim", "claude.md"], typed: "nvim claude.md" }, names),
    ).toBeUndefined();
  });
});
