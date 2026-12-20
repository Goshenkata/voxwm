/**
 * Wraps a Desktop so that it reads real state (windows, workspaces, screenshots) but only logs
 * what it would change. Used by `voxwm daemon --dry-run` and the tests.
 */
import { formatCombo } from "../actions/keys.ts";
import type { Desktop } from "./types.ts";

export type DryRunLog = (line: string) => void;

export function dryRunDesktop(real: Desktop, log: DryRunLog): Desktop {
  return {
    id: `${real.id} (dry run)`,
    screen: real.screen,
    wm: {
      name: real.wm.name,
      windows: (signal) => real.wm.windows(signal),
      workspaces: (signal) => real.wm.workspaces(signal),
      focusedOutput: (signal) => real.wm.focusedOutput(signal),
      variables: (signal) => real.wm.variables(signal),
      command: async (command) => log(`wm: ${command}`),
    },
    keyboard: {
      press: async (combos) => log(`key: ${combos.map(formatCombo).join(" ")}`),
      type: async (text) => log(`type: ${JSON.stringify(text)}`),
      hold: async (combo) => log(`hold: ${formatCombo(combo)}`),
      release: async (combo) => log(`release: ${formatCombo(combo)}`),
    },
    pointer: {
      moveTo: async (p) => log(`pointer: move to ${Math.round(p.x)},${Math.round(p.y)}`),
      click: async (button, count) => log(`pointer: ${button} click x${count}`),
      scroll: async (direction, amount) => log(`pointer: scroll ${direction} x${amount}`),
    },
  };
}
