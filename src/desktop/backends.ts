/**
 * The supported sessions. This is the one place that knows i3 from Sway: each backend wires the
 * shared i3-compatible window manager to the input and capture tools of its display server.
 */
import { I3CompatibleWindowManager } from "./i3-compatible.ts";
import type { Desktop, DesktopBackend } from "./types.ts";
import { GrimCapture, SwaySeatPointer, WtypeKeyboard, YdotoolWheel } from "./wayland.ts";
import { MaimCapture, XdotoolKeyboard, XdotoolPointer } from "./x11.ts";

export const swayBackend: DesktopBackend = {
  id: "sway",
  tools: ["swaymsg", "wtype", "grim", "ydotool"],
  matches: (env) => Boolean(env.SWAYSOCK),
  checks: (env) => YdotoolWheel.checks(env),
  create: () => {
    const wm = new I3CompatibleWindowManager("sway", "swaymsg");
    return {
      id: "sway",
      wm,
      keyboard: new WtypeKeyboard(),
      pointer: new SwaySeatPointer(wm, new YdotoolWheel()),
      screen: new GrimCapture(),
    };
  },
};

export const i3Backend: DesktopBackend = {
  id: "i3",
  tools: ["i3-msg", "xdotool", "maim"],
  matches: (env) =>
    Boolean(env.I3SOCK) || (env.XDG_CURRENT_DESKTOP === "i3" && Boolean(env.DISPLAY)),
  create: () => ({
    id: "i3",
    wm: new I3CompatibleWindowManager("i3", "i3-msg"),
    keyboard: new XdotoolKeyboard(),
    pointer: new XdotoolPointer(),
    screen: new MaimCapture(),
  }),
};

export const DESKTOP_BACKENDS: readonly DesktopBackend[] = [swayBackend, i3Backend];

export function detectBackend(env: NodeJS.ProcessEnv = process.env): DesktopBackend {
  const backend = DESKTOP_BACKENDS.find((b) => b.matches(env));
  if (!backend) {
    const known = DESKTOP_BACKENDS.map((b) => b.id).join(", ");
    throw new Error(`No supported window manager found (supported: ${known}).`);
  }
  return backend;
}

export function createDesktop(env: NodeJS.ProcessEnv = process.env): Desktop {
  return detectBackend(env).create(env);
}
