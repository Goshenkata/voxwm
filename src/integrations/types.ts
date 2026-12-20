/**
 * App integrations: what voxwm knows about a kind of window beyond its title. Each one adds a few
 * short lines under its windows in the planner's desktop view (a browser's tabs, a terminal's
 * recent output), and may take dictation (a chat app gets the words instead of a command).
 */
import type { Plan } from "../actions/schema.ts";
import type { WindowInfo } from "../desktop/types.ts";
import type { Utterance } from "../intent/types.ts";

export interface ViewRequest {
  /** Every open window; an integration picks out its own. */
  readonly windows: readonly WindowInfo[];
  readonly focused: WindowInfo | undefined;
  readonly signal: AbortSignal;
}

export interface WindowIntegration {
  readonly id: string;
  /**
   * Lines to show under each of its windows, keyed by window id. Called once per view for all
   * windows, so one request to the app covers them all. Lines should already be short.
   */
  describe(request: ViewRequest): Promise<ReadonlyMap<number, readonly string[]>>;
  /**
   * For windows that take dictation: the plan that sends `utterance` to `window`, or undefined if
   * this window doesn't. Asked only for the focused window, after the fixed phrases.
   */
  dictate?(
    window: WindowInfo,
    utterance: Utterance,
    signal: AbortSignal,
  ): Promise<Plan | undefined>;
}

/** Shortens text for the view: one line, at most `max` characters. */
export function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
