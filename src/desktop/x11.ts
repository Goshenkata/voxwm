/** X11 input and capture: xdotool for keys and the pointer, maim for screenshots. */
import type { KeyCombo } from "../actions/keys.ts";
import type { Direction, MouseButton, Point, Rect } from "../core/types.ts";
import { run } from "../util/process.ts";
import type { CaptureOptions, Keyboard, Pointer, ScreenCapture } from "./types.ts";

const BUTTONS: Readonly<Record<MouseButton, number>> = { left: 1, middle: 2, right: 3 };

/** X11 numbers wheel directions as buttons 4 to 7. */
const WHEEL: Readonly<Record<Direction, number>> = { up: 4, down: 5, left: 6, right: 7 };

/** xdotool's name for a combo; it already uses ctrl/shift/alt/super and keysym names. */
export function xdotoolCombo(combo: KeyCombo): string {
  return [...combo.modifiers, combo.key].join("+");
}

function opts(signal?: AbortSignal) {
  return signal ? { signal } : {};
}

export class XdotoolKeyboard implements Keyboard {
  async press(combos: readonly KeyCombo[], signal?: AbortSignal): Promise<void> {
    if (combos.length === 0) return;
    await run(
      "xdotool",
      ["key", "--clearmodifiers", "--delay", "40", ...combos.map(xdotoolCombo)],
      opts(signal),
    );
  }

  async type(text: string, signal?: AbortSignal): Promise<void> {
    await run("xdotool", ["type", "--clearmodifiers", "--delay", "8", "--", text], opts(signal));
  }

  async hold(combo: KeyCombo, signal?: AbortSignal): Promise<void> {
    await run("xdotool", ["keydown", xdotoolCombo(combo)], opts(signal));
  }

  async release(combo: KeyCombo, signal?: AbortSignal): Promise<void> {
    await run("xdotool", ["keyup", xdotoolCombo(combo)], opts(signal));
  }
}

export class XdotoolPointer implements Pointer {
  async moveTo(point: Point, signal?: AbortSignal): Promise<void> {
    const x = String(Math.round(point.x));
    const y = String(Math.round(point.y));
    await run("xdotool", ["mousemove", "--sync", x, y], opts(signal));
  }

  async click(button: MouseButton, count: number, signal?: AbortSignal): Promise<void> {
    const args = ["click", "--repeat", String(count), String(BUTTONS[button])];
    await run("xdotool", args, opts(signal));
  }

  async scroll(direction: Direction, amount: number, signal?: AbortSignal): Promise<void> {
    const args = ["click", "--repeat", String(amount), "--delay", "15", String(WHEEL[direction])];
    await run("xdotool", args, opts(signal));
  }
}

export class MaimCapture implements ScreenCapture {
  async capture(rect: Rect, signal?: AbortSignal, options?: CaptureOptions): Promise<Buffer> {
    const geometry = `${rect.width}x${rect.height}+${rect.x}+${rect.y}`;
    const format = options?.format === "jpeg" ? "jpg" : "png";
    return run("maim", ["--hidecursor", "--format", format, "--geometry", geometry], opts(signal));
  }
}
