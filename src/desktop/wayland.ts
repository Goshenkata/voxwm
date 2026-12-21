/**
 * Wayland (Sway) input and capture. wtype sends keys through the virtual-keyboard protocol; Sway's
 * own `seat cursor` commands move and click the pointer; ydotool scrolls, because Sway's emulated
 * wheel moves a page by a pixel or two; grim takes screenshots.
 */

import { access } from "node:fs/promises";
import { join } from "node:path";
import { formatCombo, type KeyCombo, type Modifier } from "../actions/keys.ts";
import type { Direction, MouseButton, Point, Rect } from "../core/types.ts";
import { CommandError, run } from "../util/process.ts";
import { evdevCodes } from "./evdev.ts";
import type {
  CaptureOptions,
  HealthCheck,
  Keyboard,
  Pointer,
  ScreenCapture,
  Wheel,
  WindowManager,
} from "./types.ts";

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

  // wtype's keys come up when it exits, so held keys go through ydotool's lasting device.
  async hold(combo: KeyCombo, signal?: AbortSignal): Promise<void> {
    await ydotoolKeys(combo, (codes) => codes.map((c) => `${c}:1`), signal);
  }

  async release(combo: KeyCombo, signal?: AbortSignal): Promise<void> {
    await ydotoolKeys(combo, (codes) => codes.toReversed().map((c) => `${c}:0`), signal);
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
  private readonly wheel: Wheel | undefined;
  private readonly seat: string;

  /**
   * @param wheel scrolls instead of Sway's emulated wheel buttons
   * @param seat Sway seat name; "-" is the current seat
   */
  constructor(wm: WindowManager, wheel?: Wheel, seat = "-") {
    this.wm = wm;
    this.wheel = wheel;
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
    if (this.wheel) return this.wheel.scroll(direction, amount, signal);
    return this.tap(SEAT_WHEEL[direction], amount, signal);
  }
}

/** Wheel notches as [horizontal, vertical]; the kernel counts up and right as positive. */
const WHEEL_SIGNS: Readonly<Record<Direction, readonly [number, number]>> = {
  up: [0, 1],
  down: [0, -1],
  left: [-1, 0],
  right: [1, 0],
};

/** ydotool arguments for `notches` wheel clicks in one direction. */
export function ydotoolWheelArgs(direction: Direction, notches: number): string[] {
  const n = Math.max(1, Math.round(notches));
  const [x, y] = WHEEL_SIGNS[direction];
  return ["mousemove", "--wheel", "--", String(x * n), String(y * n)];
}

/** ydotoold's socket: $YDOTOOL_SOCKET, else in the runtime directory. */
export function ydotoolSocket(env: NodeJS.ProcessEnv = process.env): string {
  return env.YDOTOOL_SOCKET ?? join(env.XDG_RUNTIME_DIR ?? "/tmp", ".ydotool_socket");
}

const YDOTOOLD_HINT = "start it: systemctl --user enable --now ydotool";

/** A real wheel: ydotoold's virtual mouse (uinput), which every app scrolls by its usual step. */
async function ydotoolKeys(
  combo: KeyCombo,
  events: (codes: number[]) => string[],
  signal?: AbortSignal,
): Promise<void> {
  const codes = evdevCodes(combo);
  if (!codes) throw new Error(`can't hold "${formatCombo(combo)}" with ydotool`);
  try {
    await run("ydotool", ["key", ...events(codes)], opts(signal));
  } catch (error) {
    if (error instanceof CommandError && /socket/i.test(error.stderr))
      throw new Error(`ydotoold is not running (${YDOTOOLD_HINT})`);
    throw error;
  }
}

export class YdotoolWheel implements Wheel {
  async scroll(direction: Direction, amount: number, signal?: AbortSignal): Promise<void> {
    try {
      await run("ydotool", ydotoolWheelArgs(direction, amount), opts(signal));
    } catch (error) {
      if (error instanceof CommandError && /socket/i.test(error.stderr))
        throw new Error(`ydotoold is not running (${YDOTOOLD_HINT})`);
      throw error;
    }
  }

  static async checks(env: NodeJS.ProcessEnv): Promise<readonly HealthCheck[]> {
    const socket = ydotoolSocket(env);
    const ok = await access(socket).then(
      () => true,
      () => false,
    );
    return [{ ok, label: `ydotoold (scrolling): ${socket}`, hint: YDOTOOLD_HINT }];
  }
}

export class GrimCapture implements ScreenCapture {
  async capture(rect: Rect, signal?: AbortSignal, options?: CaptureOptions): Promise<Buffer> {
    const geometry = `${rect.x},${rect.y} ${rect.width}x${rect.height}`;
    const format = options?.format ?? "png";
    const args =
      format === "jpeg"
        ? ["-t", "jpeg", "-q", String(options?.quality ?? 80), "-g", geometry, "-"]
        : ["-t", "png", "-g", geometry, "-"];
    return run("grim", args, opts(signal));
  }
}
