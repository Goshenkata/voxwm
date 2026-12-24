import { describe, expect, it } from "vitest";
import { isChatter, isCutOff, joinCutOff } from "../src/intent/fragments.ts";
import { toUtterance } from "../src/intent/normalize.ts";
import { BUILTIN_RULES, RuleResolver } from "../src/intent/rules.ts";
import { resolveContext } from "./helpers.ts";

const WORDS = ["computer", "jarvis", "charvis"];
const u = (raw: string) => toUtterance(raw, WORDS);

describe("cut-off starts and chatter", () => {
  it.each([
    "Go to.",
    "Go to workspace.",
    "Type.",
    "Click",
    "To.",
    "Open the",
    "Move it to workspace",
  ])("%s is cut off", (raw) => expect(isCutOff(u(raw).text)).toBe(true));

  it.each([
    "Go to workspace three.",
    "Go back.",
    "Open Firefox.",
    "Scroll down.",
    "Close",
    "Next.",
  ])("%s is a whole command", (raw) => {
    expect(isCutOff(u(raw).text)).toBe(false);
    expect(isChatter(u(raw).text)).toBe(false);
  });

  it.each(["Hey.", "Bro.", "Yeah.", "Okay.", "Prova, prova."])("%s is chatter", (raw) =>
    expect(isChatter(u(raw).text)).toBe(true),
  );

  it("joins the rest of a cut-off command", () => {
    expect(joinCutOff(u("Go to workspace."), u("Three."))).toEqual({
      raw: "Go to workspace Three.",
      text: "go to workspace three",
    });
    expect(joinCutOff(u("Go to."), u("The moodle on this page."))?.text).toBe(
      "go to the moodle on this page",
    );
  });

  it("leaves a new command or chatter alone", () => {
    expect(joinCutOff(u("Go to."), u("Go back."))).toBeUndefined();
    expect(joinCutOff(u("Go to."), u("Yeah."))).toBeUndefined();
  });

  it("covers no phrase the fixed commands handle", async () => {
    const rules = new RuleResolver(BUILTIN_RULES);
    for (const text of ["go to", "go to workspace", "type", "hey", "hello", "bro", "search for"])
      expect(await rules.resolve(u(text), resolveContext())).toBeUndefined();
  });
});

describe("command words", () => {
  it.each([
    ["Jarvis, open Firefox.", "open firefox"],
    ["Hey Jarvis, open Firefox.", "open firefox"],
    ["Charvis.", ""],
    ["Computer go to workspace 2.", "go to workspace 2"],
  ])("%s", (raw, text) => {
    expect(u(raw)).toMatchObject({ text, addressed: true });
  });

  it("only counts whole words at the start", () => {
    expect(u("Computers are slow.").addressed).toBeUndefined();
    expect(u("Open the computer vision course.").addressed).toBeUndefined();
  });
});
