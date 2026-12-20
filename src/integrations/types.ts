/**
 * App integrations: what voxwm knows about a kind of window beyond its title. Each one adds a few
 * short lines under its windows in the planner's desktop view (a browser's tabs, a terminal's
 * recent output), and may say how to start a chat app's own voice input.
 */
import type { WindowInfo } from "../desktop/types.ts";
import type { VoiceTarget } from "./dictation.ts";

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
   * For chat windows with their own voice input: how to start and stop it. Asked for the focused
   * window when you start speaking; undefined for windows that don't have one.
   */
  voiceTarget?(window: WindowInfo, signal: AbortSignal): Promise<VoiceTarget | undefined>;
}

/** Shortens text for the view: one line, at most `max` characters. */
export function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
