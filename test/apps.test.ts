import { describe, expect, it } from "vitest";
import { DesktopAppCatalog, parseDesktopEntry } from "../src/apps/catalog.ts";
import { parseWmVariables, systemApps } from "../src/apps/roles.ts";
import { findAppWindow } from "../src/intent/windows.ts";
import { windowInfo } from "./helpers.ts";

describe("role apps", () => {
  it("reads window manager variables, expanding ones used inside others", () => {
    const vars = parseWmVariables(
      "set $mod Mod4\nset $term kitty -1\n  set $menu wmenu-run\nset $run $term -e htop\n# set $x y",
    );
    expect(vars).toEqual({
      mod: "Mod4",
      term: "kitty -1",
      menu: "wmenu-run",
      run: "kitty -1 -e htop",
    });
  });

  it("takes the terminal from $term and the browser from the XDG default", async () => {
    const apps = await systemApps({
      wmVariables: async () => ({ term: "kitty -1" }),
      defaultBrowser: async () => "firefox.desktop",
    });
    expect(apps).toEqual({ terminal: ["kitty", "-1"], browser: "firefox.desktop" });
  });

  it("leaves out roles the desktop doesn't name, and survives errors", async () => {
    const apps = await systemApps({
      wmVariables: async () => {
        throw new Error("no window manager");
      },
      defaultBrowser: async () => undefined,
    });
    expect(apps).toEqual({});
  });
});

describe("finding windows by app", () => {
  const firefox = parseDesktopEntry(
    "firefox.desktop",
    "/usr/share/applications/firefox.desktop",
    "[Desktop Entry]\nType=Application\nName=Firefox\nStartupWMClass=firefox",
  );
  if (!firefox) throw new Error("entry did not parse");
  const catalog = new DesktopAppCatalog([
    {
      id: "terminal",
      name: "terminal",
      keywords: [],
      launch: { kind: "command", argv: ["kitty", "-1"] },
    },
    { ...firefox, id: "browser", name: "browser", desktopId: "firefox.desktop" },
    firefox,
  ]);
  const windows = [
    windowInfo({ id: 1, app: "firefox", title: "Terminal tips - Mozilla Firefox" }),
    windowInfo({ id: 2, app: "kitty", title: "~", focused: true }),
  ];

  it("names the windows a role's app opens", () => {
    expect(catalog.windowNames("terminal")).toEqual(["kitty", "terminal"]);
    expect(catalog.windowNames("browser")).toEqual(["firefox", "browser"]);
    expect(catalog.windowNames("nothing like this")).toEqual([]);
  });

  it("finds the terminal by role, not by a title that mentions it", () => {
    expect(findAppWindow("the terminal", windows, catalog)?.id).toBe(2);
    expect(findAppWindow("my browser", windows, catalog)?.id).toBe(1);
    expect(findAppWindow("tips", windows, catalog)?.id).toBe(1); // still matches titles
  });

  it("never picks a window on another workspace while one here matches", () => {
    const desk = [
      windowInfo({ id: 3, app: "kitty", title: "claude", workspace: "1" }),
      windowInfo({ id: 5, app: "kitty", title: "~", workspace: "8" }),
      windowInfo({ id: 6, app: "kitty", title: "~", workspace: "8", focused: true }),
    ];
    expect(findAppWindow("terminal", desk, catalog)?.id).toBe(5);
    expect(findAppWindow("terminal", desk, catalog, { preferFocused: true })?.id).toBe(6);
    const alone = desk.filter((w) => w.id !== 5);
    expect(findAppWindow("terminal", alone, catalog)?.id).toBe(6);
    // Nothing here matches: then another workspace's window it is.
    expect(
      findAppWindow(
        "firefox",
        [...desk, windowInfo({ id: 9, app: "firefox", workspace: "9" })],
        catalog,
      )?.id,
    ).toBe(9);
  });
});
