import { describe, expect, it } from "vitest";
import { parseCombo } from "../src/actions/keys.ts";
import {
  DESKTOP_BACKENDS,
  detectBackend,
  i3Backend,
  swayBackend,
} from "../src/desktop/backends.ts";
import { windowsFromTree } from "../src/desktop/i3-compatible.ts";
import { wtypeComboArgs } from "../src/desktop/wayland.ts";
import { quote, wmCommands } from "../src/desktop/wm-commands.ts";
import { xdotoolCombo } from "../src/desktop/x11.ts";

const r = { x: 0, y: 0, width: 100, height: 100 };

describe("backend detection", () => {
  it("picks Sway when SWAYSOCK is set, even with DISPLAY (XWayland)", () => {
    expect(detectBackend({ SWAYSOCK: "/run/sway.sock", DISPLAY: ":0" })).toBe(swayBackend);
  });
  it("picks i3 from I3SOCK", () => {
    expect(detectBackend({ I3SOCK: "/run/i3.sock" })).toBe(i3Backend);
  });
  it("throws for unknown sessions, naming the supported ones", () => {
    expect(() => detectBackend({ XDG_CURRENT_DESKTOP: "GNOME" })).toThrow(/i3/);
  });
  it("every backend lists the tools it runs", () => {
    for (const backend of DESKTOP_BACKENDS) expect(backend.tools.length).toBeGreaterThan(0);
  });
});

describe("window manager commands (shared by i3 and Sway)", () => {
  it("addresses numbered workspaces by number and others by quoted name", () => {
    expect(wmCommands.focusWorkspace(3)).toBe("workspace number 3");
    expect(wmCommands.focusWorkspace("3")).toBe("workspace number 3");
    expect(wmCommands.focusWorkspace("my music")).toBe('workspace "my music"');
    expect(wmCommands.moveToWorkspace(2)).toBe("move container to workspace number 2");
  });
  it("quotes names that try to inject another command", () => {
    expect(quote('x"; exec rm -rf ~')).toBe('"x\\"; exec rm -rf ~"');
  });
  it("maps window ops", () => {
    expect(wmCommands.window("close")).toBe("kill");
    expect(wmCommands.window("fullscreen")).toBe("fullscreen toggle");
    expect(wmCommands.focusWindow(42)).toBe("[con_id=42] focus");
  });
});

describe("windowsFromTree", () => {
  it("reads X11 class and Wayland app_id, skipping docks and the scratchpad", () => {
    const tree = {
      id: 1,
      type: "root",
      rect: r,
      nodes: [
        {
          id: 2,
          type: "output",
          rect: r,
          nodes: [
            {
              id: 3,
              type: "dockarea",
              rect: r,
              nodes: [{ id: 4, type: "con", rect: r, window_properties: { class: "Polybar" } }],
            },
            {
              id: 5,
              type: "workspace",
              name: "1",
              rect: r,
              nodes: [
                {
                  id: 6,
                  type: "con",
                  name: "GitHub",
                  rect: r,
                  focused: true,
                  window_properties: { class: "firefox" },
                },
                { id: 7, type: "con", name: "foot", rect: r, app_id: "foot" },
              ],
              floating_nodes: [
                { id: 8, type: "floating_con", name: "calc", rect: r, app_id: "qalculate" },
              ],
            },
            {
              id: 9,
              type: "workspace",
              name: "__i3_scratch",
              rect: r,
              nodes: [{ id: 10, type: "con", rect: r, app_id: "hidden" }],
            },
          ],
        },
      ],
    };
    expect(windowsFromTree(tree).map((w) => [w.id, w.app, w.workspace, w.focused])).toEqual([
      [6, "firefox", "1", true],
      [7, "foot", "1", false],
      [8, "qalculate", "1", false],
    ]);
  });
});

describe("input drivers", () => {
  const combo = (text: string) => {
    const c = parseCombo(text);
    if (!c) throw new Error(text);
    return c;
  };
  it("xdotool takes the canonical combo as is", () => {
    expect(xdotoolCombo(combo("ctrl+shift+t"))).toBe("ctrl+shift+t");
    expect(xdotoolCombo(combo("super+1"))).toBe("super+1");
  });
  it("wtype holds modifiers, taps the key and releases in reverse", () => {
    expect(wtypeComboArgs(combo("ctrl+shift+t"))).toEqual([
      "-M",
      "ctrl",
      "-M",
      "shift",
      "-k",
      "t",
      "-m",
      "shift",
      "-m",
      "ctrl",
    ]);
    expect(wtypeComboArgs(combo("super+1"))).toEqual(["-M", "logo", "-k", "1", "-m", "logo"]);
    expect(wtypeComboArgs(combo("Return"))).toEqual(["-k", "Return"]);
  });
});
