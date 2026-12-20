/**
 * Chat windows with their own voice input (Claude Desktop, Claude Code). While one is focused,
 * voxwm doesn't act on what you say: when you start talking it starts the app's own dictation
 * (holds or presses its push-to-talk key), and when you stop it lets go, so the app records and
 * transcribes itself. Which windows, and their keys, is the settings' `dictation` section.
 */
import type { KeyCombo } from "../actions/keys.ts";
import type { WindowInfo } from "../desktop/types.ts";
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

/** How to drive one app's own dictation. */
export interface VoiceTarget {
  readonly name: string;
  /**
   * Held while you speak (push-to-talk), or pressed once to start and once to stop. Without one,
   * voxwm just stays out of the way there (you start the app's dictation yourself).
   */
  readonly trigger?: { readonly hold: KeyCombo } | { readonly toggle: readonly KeyCombo[] };
  /** Pressed after recording stops, such as Return when the app doesn't send by itself. */
  readonly after: readonly KeyCombo[];
  /** Optional wait (ms) between stopping recording and pressing `after` keys. */
  readonly afterDelayMs?: number | undefined;
  /** Pressed to throw the recording away when what you said was a command for voxwm. */
  readonly cancel: readonly KeyCombo[];
  /** For toggle triggers: stop recording first, then press `cancel` keys (e.g. to clear text). */
  readonly cancelAfterStop?: boolean | undefined;
  /** Optional wait (ms) between stopping recording and pressing `cancel` keys. */
  readonly cancelDelayMs?: number | undefined;
}

/** A configured target: which windows it applies to, and how. */
export interface VoiceTargetRule extends VoiceTarget {
  /** Window app ids or X11 classes ("com.anthropic.Claude"). */
  readonly apps?: readonly string[];
  /** Programs running in a terminal ("claude"). */
  readonly terminalPrograms?: readonly string[];
}

const basename = (path: string) => path.split("/").at(-1) ?? path;

/** Whether a running program is one of `names`: by what was typed, else its command line. */
export function isProgram(program: RunningProgram, names: readonly string[]): boolean {
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  const typed = program.typed?.trim().split(/\s+/)[0];
  const candidates = [typed, ...program.argv.slice(0, 2)].filter((c): c is string => Boolean(c));
  return candidates.some((c) => wanted.has(basename(c).toLowerCase()));
}

/** Finds the voice target for a focused window from the configured rules. */
export class VoiceTargets implements WindowIntegration {
  readonly id = "dictation";
  readonly #rules: readonly VoiceTargetRule[];
  readonly #terminals: readonly TerminalInspector[];
  /** Integrations that know their own windows' dictation (VS Code's chat panel). */
  readonly #others: readonly WindowIntegration[];

  constructor(
    rules: readonly VoiceTargetRule[],
    terminals: readonly TerminalInspector[],
    others: readonly WindowIntegration[] = [],
  ) {
    this.#rules = rules;
    this.#terminals = terminals;
    this.#others = others;
  }

  async describe(): Promise<Map<number, string[]>> {
    return new Map();
  }

  async voiceTarget(window: WindowInfo, signal: AbortSignal): Promise<VoiceTarget | undefined> {
    const app = window.app.toLowerCase();
    const byApp = this.#rules.find((r) => r.apps?.some((a) => a.toLowerCase() === app));
    if (byApp) return byApp;
    for (const other of this.#others) {
      const target = await other.voiceTarget?.(window, signal).catch(() => undefined);
      if (target) return target;
    }
    const programRules = this.#rules.filter((r) => r.terminalPrograms?.length);
    if (programRules.length === 0) return undefined;
    for (const terminal of this.#terminals) {
      const program = await terminal.program(window, signal).catch(() => undefined);
      if (!program) continue;
      const rule = programRules.find((r) => isProgram(program, r.terminalPrograms ?? []));
      if (rule) return rule;
    }
    return undefined;
  }
}
