/**
 * Linux input key codes (linux/input-event-codes.h) for ydotool, which presses keys on a virtual
 * keyboard device rather than by keysym.
 */
import type { KeyCombo, Modifier } from "../actions/keys.ts";

const MODIFIER_CODES: Readonly<Record<Modifier, number>> = {
  ctrl: 29,
  shift: 42,
  alt: 56,
  super: 125,
};

const ROWS: readonly [string, number][] = [
  ["1234567890", 2],
  ["qwertyuiop", 16],
  ["asdfghjkl", 30],
  ["zxcvbnm", 44],
];

const KEY_CODES: Readonly<Record<string, number>> = {
  ...Object.fromEntries(ROWS.flatMap(([keys, first]) => [...keys].map((k, i) => [k, first + i]))),
  ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`F${i + 1}`, 59 + i])),
  F11: 87,
  F12: 88,
  Escape: 1,
  minus: 12,
  equal: 13,
  BackSpace: 14,
  Tab: 15,
  Return: 28,
  semicolon: 39,
  apostrophe: 40,
  grave: 41,
  backslash: 43,
  comma: 51,
  period: 52,
  slash: 53,
  space: 57,
  Home: 102,
  Up: 103,
  Page_Up: 104,
  Left: 105,
  Right: 106,
  End: 107,
  Down: 108,
  Page_Down: 109,
  Insert: 110,
  Delete: 111,
  Menu: 127,
};

/** The codes to press for a combo, modifiers first; undefined for keys without a code here. */
export function evdevCodes(combo: KeyCombo): number[] | undefined {
  const key = KEY_CODES[combo.key];
  if (key === undefined) return undefined;
  return [...combo.modifiers.map((m) => MODIFIER_CODES[m]), key];
}
