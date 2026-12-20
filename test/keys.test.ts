import { describe, expect, it } from "vitest";
import {
  CANONICAL_COMBO_PATTERN,
  formatCombo,
  parseCombo,
  parseComboSequence,
} from "../src/actions/keys.ts";

const combo = (text: string) => {
  const c = parseCombo(text);
  return c && formatCombo(c);
};

describe("parseCombo", () => {
  it.each([
    ["ctrl+t", "ctrl+t"],
    ["Control T", "ctrl+t"],
    ["control-shift-t", "ctrl+shift+t"],
    ["shift ctrl t", "ctrl+shift+t"], // modifiers in canonical order
    ["super one", "super+1"],
    ["Windows 3", "super+3"],
    ["meta+1", "super+1"],
    ["alt F4", "alt+F4"],
    ["enter", "Return"],
    ["page down", "Page_Down"],
    ["ctrl page up", "ctrl+Page_Up"],
    ["escape", "Escape"],
    ["ctrl comma", "ctrl+comma"],
  ])("%s → %s", (text, expected) => {
    expect(combo(text)).toBe(expected);
  });

  it.each(["", "ctrl", "ctrl+", "super, alt, 1", "ctrl t x", "banana", "Super + D + E"])(
    "rejects %j",
    (text) => {
      expect(parseCombo(text)).toBeUndefined();
    },
  );
});

describe("parseComboSequence", () => {
  it("splits on then, and, commas", () => {
    expect(parseComboSequence("ctrl l then ctrl c")?.map(formatCombo)).toEqual([
      "ctrl+l",
      "ctrl+c",
    ]);
    expect(parseComboSequence("ctrl+t, enter")?.map(formatCombo)).toEqual(["ctrl+t", "Return"]);
  });

  it("rejects the whole sequence if any part is not a combo", () => {
    expect(parseComboSequence("ctrl t then banana")).toBeUndefined();
  });
});

describe("CANONICAL_COMBO_PATTERN", () => {
  const re = new RegExp(CANONICAL_COMBO_PATTERN);
  it("accepts canonical combos and nothing half-written", () => {
    for (const ok of ["ctrl+t", "alt+Left", "ctrl+shift+Page_Down", "Return", "super+1", "F5"]) {
      expect(re.test(ok), ok).toBe(true);
    }
    for (const bad of ["ctrl+", "Back", "ctrl+enter", "Ctrl+T", "super, alt, 1"]) {
      expect(re.test(bad), bad).toBe(false);
    }
  });

  it("every canonical combo it accepts also parses", () => {
    for (const text of ["ctrl+shift+t", "alt+F4", "shift+super+q", "ctrl+bracketleft"]) {
      expect(re.test(text)).toBe(true);
      expect(combo(text)).toBe(text);
    }
  });
});
