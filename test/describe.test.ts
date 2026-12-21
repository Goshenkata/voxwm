import { describe, expect, it } from "vitest";
import { describeFocus, describeWindows, positionOf } from "../src/intent/describe.ts";
import { WORKSPACES, windowInfo } from "./helpers.ts";

const at = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

describe("describeWindows", () => {
  const left = windowInfo({ id: 1, app: "kitty", title: "~", rect: at(0, 0, 960, 1200) });
  const right = windowInfo({
    id: 2,
    app: "firefox",
    title: "GitHub",
    focused: true,
    rect: at(960, 0, 960, 1200),
  });
  const other = windowInfo({ id: 3, app: "kitty", title: "btop", workspace: "2" });

  it("places windows relative to their workspace neighbours", () => {
    expect(positionOf(left, [left, right])).toBe("left");
    expect(positionOf(right, [left, right])).toBe("right");
    expect(positionOf(other, [other])).toBe("full");
  });

  it("lists the current workspace first, left to right", () => {
    const text = describeWindows({
      windows: [right, left, other],
      workspaces: WORKSPACES,
      focused: right,
    });
    expect(text).toBe(
      [
        "Workspace 1 (current):",
        '  kitty "~" (left, 50% wide)',
        '  firefox "GitHub" (right, 50% wide, focused)',
        "Workspace 2:",
        '  kitty "btop" (full)',
        "Workspace music: empty",
      ].join("\n"),
    );
  });

  it("summarizes the focused window in a single top-level line", () => {
    expect(
      describeFocus({ windows: [right, left, other], workspaces: WORKSPACES, focused: right }),
    ).toBe('Currently looking at: firefox "GitHub" on Workspace 1');
    expect(describeFocus({ windows: [], workspaces: WORKSPACES, focused: undefined })).toBe(
      "Currently looking at: empty Workspace 1 (no focused window)",
    );
  });
});
