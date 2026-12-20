/**
 * Windows that take dictation: while one is focused, what you say is typed into it and sent
 * instead of being run as a command. Chat apps (Claude Desktop) are matched by their window's app
 * id, chat programs in a terminal (Claude Code) by the program running there. Which ones is in the
 * settings' `dictation` section.
 */
import type { Plan } from "../actions/schema.ts";
import type { WindowInfo } from "../desktop/types.ts";
import type { Utterance } from "../intent/types.ts";
import type { WindowIntegration } from "./types.ts";

/** The program running in a terminal window, from a terminal integration. */
export interface RunningProgram {
  /** The foreground process's command line. */
  readonly argv: readonly string[];
  /** What was typed at the shell to start it, when the terminal knows. */
  readonly typed?: string | undefined;
}

/** Terminal integrations that can tell what's running in a window. */
export interface TerminalInspector {
  /** The program in front, or undefined at the shell prompt or for windows it doesn't know. */
  program(window: WindowInfo, signal: AbortSignal): Promise<RunningProgram | undefined>;
}

export interface DictationOptions {
  /** Press Enter after the text. */
  readonly submit: boolean;
}

function dictationPlan(utterance: Utterance, target: string, { submit }: DictationOptions): Plan {
  return {
    steps: [{ action: "type", text: utterance.raw, submit }],
    origin: "dictation",
    request: `to ${target}: ${utterance.raw}`,
  };
}

const lower = (names: readonly string[]) => new Set(names.map((n) => n.toLowerCase()));

/** Apps whose windows take dictation, by app id or X11 class: "com.anthropic.Claude". */
export class AppDictation implements WindowIntegration {
  readonly id = "dictation:apps";
  readonly #apps: ReadonlySet<string>;
  readonly #options: DictationOptions;

  constructor(apps: readonly string[], options: DictationOptions) {
    this.#apps = lower(apps);
    this.#options = options;
  }

  async describe(): Promise<Map<number, string[]>> {
    return new Map();
  }

  async dictate(window: WindowInfo, utterance: Utterance): Promise<Plan | undefined> {
    return this.#apps.has(window.app.toLowerCase())
      ? dictationPlan(utterance, window.app, this.#options)
      : undefined;
  }
}

const basename = (path: string) => path.split("/").at(-1) ?? path;

/** Whether a running program is one of `names`: by what was typed, else its command line. */
export function isProgram(program: RunningProgram, names: ReadonlySet<string>): string | undefined {
  const typed = program.typed?.trim().split(/\s+/)[0];
  const candidates = [typed, ...program.argv.slice(0, 2)].filter((c): c is string => Boolean(c));
  return candidates.map(basename).find((c) => names.has(c.toLowerCase()));
}

/** Programs in a terminal that take dictation: "claude". */
export class TerminalProgramDictation implements WindowIntegration {
  readonly id = "dictation:terminal";
  readonly #terminals: readonly TerminalInspector[];
  readonly #programs: ReadonlySet<string>;
  readonly #options: DictationOptions;

  constructor(
    terminals: readonly TerminalInspector[],
    programs: readonly string[],
    options: DictationOptions,
  ) {
    this.#terminals = terminals;
    this.#programs = lower(programs);
    this.#options = options;
  }

  async describe(): Promise<Map<number, string[]>> {
    return new Map();
  }

  async dictate(
    window: WindowInfo,
    utterance: Utterance,
    signal: AbortSignal,
  ): Promise<Plan | undefined> {
    if (this.#programs.size === 0) return undefined;
    for (const terminal of this.#terminals) {
      const program = await terminal.program(window, signal).catch(() => undefined);
      const name = program && isProgram(program, this.#programs);
      if (name) return dictationPlan(utterance, name, this.#options);
    }
    return undefined;
  }
}
