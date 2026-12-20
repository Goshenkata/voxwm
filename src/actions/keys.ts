/**
 * Key combos in one canonical form: modifiers plus one XKB keysym name ("Return", "t", "F5").
 * Both xdotool (X11) and wtype (Wayland) take keysym names, so drivers only rename modifiers.
 */

export const MODIFIERS = ["ctrl", "shift", "alt", "super"] as const;
export type Modifier = (typeof MODIFIERS)[number];

export interface KeyCombo {
  readonly modifiers: readonly Modifier[];
  readonly key: string;
}

const MODIFIER_ALIASES: Readonly<Record<string, Modifier>> = {
  ctrl: "ctrl",
  control: "ctrl",
  ctl: "ctrl",
  shift: "shift",
  alt: "alt",
  option: "alt",
  super: "super",
  win: "super",
  windows: "super",
  meta: "super",
  mod: "super",
  mod4: "super",
  logo: "super",
  cmd: "super",
  command: "super",
};

const KEY_ALIASES: Readonly<Record<string, string>> = {
  enter: "Return",
  return: "Return",
  esc: "Escape",
  escape: "Escape",
  tab: "Tab",
  space: "space",
  spacebar: "space",
  backspace: "BackSpace",
  delete: "Delete",
  del: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "Page_Up",
  pagedown: "Page_Down",
  pgup: "Page_Up",
  pgdn: "Page_Down",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  print: "Print",
  printscreen: "Print",
  menu: "Menu",
  plus: "plus",
  minus: "minus",
  dash: "minus",
  hyphen: "minus",
  equal: "equal",
  equals: "equal",
  comma: "comma",
  period: "period",
  dot: "period",
  slash: "slash",
  backslash: "backslash",
  semicolon: "semicolon",
  apostrophe: "apostrophe",
  quote: "apostrophe",
  grave: "grave",
  backtick: "grave",
  ",": "comma",
  ".": "period",
  "/": "slash",
  ";": "semicolon",
  "'": "apostrophe",
  "`": "grave",
  "=": "equal",
  "[": "bracketleft",
  "]": "bracketright",
};

const DIGIT_WORDS: Readonly<Record<string, string>> = {
  zero: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
};

/** Two-word key names a speech transcript splits apart. */
const JOINED_NAMES: readonly [RegExp, string][] = [
  [/\bpage\s+up\b/g, "pageup"],
  [/\bpage\s+down\b/g, "pagedown"],
  [/\bprint\s+screen\b/g, "printscreen"],
  [/\bback\s+space\b/g, "backspace"],
  [/\bspace\s+bar\b/g, "spacebar"],
];

/** Canonical keysym names by lowercase spelling, so "page_down" or "bracketleft" parse too. */
const KEYSYMS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.values(KEY_ALIASES).map((name) => [name.toLowerCase(), name]),
);

function keyName(token: string): string | undefined {
  const alias = KEY_ALIASES[token] ?? KEYSYMS[token] ?? DIGIT_WORDS[token];
  if (alias) return alias;
  if (/^[a-z0-9]$/.test(token)) return token;
  const fn = /^f([1-9]|1[0-9]|2[0-4])$/.exec(token);
  if (fn) return `F${fn[1]}`;
  return undefined;
}

/**
 * Parses "ctrl+shift+t", "Control T", "super 1" or "alt-F4". Returns undefined for anything that
 * is not exactly modifiers plus one key, so a garbled transcript never presses a guess.
 */
export function parseCombo(text: string): KeyCombo | undefined {
  let source = text.trim().toLowerCase();
  for (const [pattern, joined] of JOINED_NAMES) source = source.replace(pattern, joined);
  const tokens = source.split(/[\s+]+|(?<=\w)-(?=\w)/).filter(Boolean);
  const modifiers = new Set<Modifier>();
  let key: string | undefined;
  for (const token of tokens) {
    const modifier = MODIFIER_ALIASES[token];
    if (modifier && key === undefined) {
      modifiers.add(modifier);
      continue;
    }
    if (key !== undefined) return undefined;
    key = keyName(token);
    if (key === undefined) return undefined;
  }
  if (key === undefined) return undefined;
  return { modifiers: MODIFIERS.filter((m) => modifiers.has(m)), key };
}

/** Parses "ctrl t then enter" or "ctrl+l, ctrl+c" into several combos, or undefined. */
export function parseComboSequence(text: string): KeyCombo[] | undefined {
  const parts = text
    .split(/\s*(?:,|\band then\b|\bthen\b|\band\b)\s*/i)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;
  const combos: KeyCombo[] = [];
  for (const part of parts) {
    const combo = parseCombo(part);
    if (!combo) return undefined;
    combos.push(combo);
  }
  return combos;
}

/** Every key name parseCombo can produce: the canonical form the planner must use. */
export const CANONICAL_KEYS: readonly string[] = [
  ...new Set([
    ...Object.values(KEY_ALIASES),
    ..."abcdefghijklmnopqrstuvwxyz0123456789",
    ...Array.from({ length: 24 }, (_, i) => `F${i + 1}`),
  ]),
];

/**
 * A regular expression for one canonical combo ("ctrl+shift+t"). Given to the model as a JSON
 * schema pattern, so it cannot produce half a combo or an invented key name.
 */
export const CANONICAL_COMBO_PATTERN = `^((${MODIFIERS.join("|")})\\+){0,3}(${CANONICAL_KEYS.map(
  (k) => k.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"),
).join("|")})$`;

export function formatCombo(combo: KeyCombo): string {
  return [...combo.modifiers, combo.key].join("+");
}
