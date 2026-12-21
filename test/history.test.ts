import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { describeSystem } from "../src/apps/system.ts";
import {
  extractHistoryCommand,
  parseShellHistory,
  ShellCommandHistory,
} from "../src/integrations/history.ts";
import {
  KittyIntegration,
  type KittyOsWindow,
  type KittyRemote,
} from "../src/integrations/kitty.ts";
import { windowInfo } from "./helpers.ts";

describe("shell command history extraction", () => {
  it("extracts bare executable names from bash, zsh, and fish lines while ignoring arguments and secrets", () => {
    expect(extractHistoryCommand("paru -Syu")).toBe("paru");
    expect(extractHistoryCommand("sudo systemctl restart NetworkManager")).toBe("systemctl");
    expect(extractHistoryCommand("API_KEY=secret123 agy --model fast")).toBe("agy");
    expect(extractHistoryCommand(": 1734800000:0;btop --utf-force")).toBe("btop");
    expect(extractHistoryCommand("- cmd: fastfetch --logo arch")).toBe("fastfetch");
    expect(extractHistoryCommand("when: 1734800000")).toBeUndefined();
    expect(extractHistoryCommand("cd /home/user/secret-project")).toBeUndefined();
    expect(extractHistoryCommand("export TOKEN=abc")).toBeUndefined();
    expect(extractHistoryCommand("./local-script.sh")).toBeUndefined();
    expect(extractHistoryCommand("r")).toBeUndefined();
  });

  it("ranks frequent non-trivial commands first", () => {
    const sample = [
      "cd ~/Projects",
      "paru",
      "paru -Syu",
      "paru",
      "agy",
      "agy",
      "btop",
      "ls -la",
      "fastfetch",
    ].join("\n");
    expect(parseShellHistory(sample, 10)).toEqual(["paru", "agy", "fastfetch", "btop"]);
  });

  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it("reads and caches shell history files read-only by mtime", async () => {
    const dir = await mkdtemp(join(tmpdir(), "voxwm-hist-"));
    dirs.push(dir);
    const histFile = join(dir, ".bash_history");
    await writeFile(histFile, "paru\nparu\nagy\nbtop\n", "utf8");

    const history = new ShellCommandHistory([histFile]);
    expect(await history.topCommands(3)).toEqual(["paru", "btop", "agy"]);
    // Cached hit returns same order without failing.
    expect(await history.topCommands(2)).toEqual(["paru", "btop"]);
  });
});

describe("terminal context integration", () => {
  it("lists common commands only under the focused kitty window", async () => {
    const osWindows: KittyOsWindow[] = [
      {
        id: 1,
        is_focused: true,
        tabs: [
          {
            id: 1,
            title: "~",
            is_active: true,
            windows: [{ id: 1, title: "~", pid: 100, cwd: "/home/user", at_prompt: true }],
          },
        ],
      },
    ];
    const remote: KittyRemote = {
      sockets: async () => ["/tmp/kitty-100"],
      pid: async () => 100,
      list: async () => osWindows,
      text: async () => "",
      focusWindow: async () => {},
      focusTab: async () => {},
    };
    const history = { topCommands: async () => ["paru", "agy", "btop"] };
    const kitty = new KittyIntegration(remote, {}, undefined, history);
    const signal = new AbortController().signal;

    const focusedWin = windowInfo({ id: 10, app: "kitty", pid: 100, focused: true });
    const focusedLines = (
      await kitty.describe({ windows: [focusedWin], focused: focusedWin, signal })
    ).get(10);
    expect(focusedLines).toContain("common commands: paru, agy, btop");

    const unfocusedWin = windowInfo({ id: 10, app: "kitty", pid: 100, focused: false });
    const unfocusedLines = (
      await kitty.describe({ windows: [unfocusedWin], focused: undefined, signal })
    ).get(10);
    expect(unfocusedLines?.some((l) => l.startsWith("common commands:"))).toBe(false);
  });

  it("includes configured CLI tools in system facts", () => {
    const text = describeSystem({
      distribution: "Arch Linux",
      windowManager: "sway",
      packageManagers: [],
      cliTools: [
        { name: "Antigravity CLI", command: "agy" },
        { name: "Claude Code", command: "claude" },
      ],
    });
    expect(text).toContain('CLI tools: Antigravity CLI (run "agy"); Claude Code (run "claude").');
  });
});
