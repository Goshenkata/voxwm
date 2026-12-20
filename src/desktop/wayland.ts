/**
 * Wayland (Sway) input and capture. wtype sends keys through the virtual-keyboard protocol; Sway's
 * own `seat cursor` commands move and click the pointer, so no uinput daemon is needed; grim takes
 * screenshots.
 */
import type { KeyCombo, Modifier } from "../actions/keys.ts";
import type { Direction, MouseButton, Point, Rect } from "../core/types.ts";
import { run } from "../util/process.ts";
import type { Keyboard, Pointer, ScreenCapture, WindowManager } from "./types.ts";

const WTYPE_MODIFIERS: Readonly<Record<Modifier, string>> = {
  ctrl: "ctrl",
  shift: "shift",
  alt: "alt",
  super: "logo",
};

/** wtype arguments for one combo: hold modifiers, tap the key, release in reverse order. */
export function wtypeComboArgs(combo: KeyCombo): string[] {
  const mods = combo.modifiers.map((m) => WTYPE_MODIFIERS[m]);
  return [
    ...mods.flatMap((m) => ["-M", m]),
    "-k",
    combo.key,
    ...mods.toReversed().flatMap((m) => ["-m", m]),
  ];
}

function opts(signal?: AbortSignal) {
  return signal ? { signal } : {};
}

export class WtypeKeyboard implements Keyboard {
  async press(combos: readonly KeyCombo[], signal?: AbortSignal): Promise<void> {
    if (combos.length === 0) return;
    const args = combos.flatMap((combo, i) => [
      ...(i > 0 ? ["-s", "40"] : []),
      ...wtypeComboArgs(combo),
    ]);
    await run("wtype", args, opts(signal));
  }

  async type(text: string, signal?: AbortSignal): Promise<void> {
    await run("wtype", ["-d", "8", "--", text], opts(signal));
  }
}

const SEAT_BUTTONS: Readonly<Record<MouseButton, string>> = {
  left: "button1",
  middle: "button2",
  right: "button3",
};

/** Sway maps buttons 4 to 7 to the scroll axes, as X11 does. */
const SEAT_WHEEL: Readonly<Record<Direction, string>> = {
  up: "button4",
  down: "button5",
  left: "button6",
  right: "button7",
};

export class SwaySeatPointer implements Pointer {
  private readonly wm: WindowManager;
  private readonly seat: string;

  /** @param seat Sway seat name; "-" is the current seat */
  constructor(wm: WindowManager, seat = "-") {
    this.wm = wm;
    this.seat = seat;
  }

  private async tap(button: string, times: number, signal?: AbortSignal): Promise<void> {
    for (let i = 0; i < times; i++) {
      await this.wm.command(`seat ${this.seat} cursor press ${button}`, signal);
      await this.wm.command(`seat ${this.seat} cursor release ${button}`, signal);
    }
  }

  async moveTo(point: Point, signal?: AbortSignal): Promise<void> {
    const x = Math.round(point.x);
    const y = Math.round(point.y);
    await this.wm.command(`seat ${this.seat} cursor set ${x} ${y}`, signal);
  }

  click(button: MouseButton, count: number, signal?: AbortSignal): Promise<void> {
    return this.tap(SEAT_BUTTONS[button], count, signal);
  }

  scroll(direction: Direction, amount: number, signal?: AbortSignal): Promise<void> {
    return this.tap(SEAT_WHEEL[direction], amount, signal);
  }
}

export class GrimCapture implements ScreenCapture {
  async capture(rect: Rect, signal?: AbortSignal): Promise<Buffer> {
    const geometry = `${rect.x},${rect.y} ${rect.width}x${rect.height}`;
    return run("grim", ["-t", "png", "-g", geometry, "-"], opts(signal));
  }
}
