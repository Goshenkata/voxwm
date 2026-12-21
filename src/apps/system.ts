/**
 * Facts about this computer for the planner: the distribution, its package managers (with the
 * commands they take, so "update my system" becomes the right one), the shell, and the terminal,
 * browser and editor in use. Read once at startup.
 */
import { readFile } from "node:fs/promises";
import { commandExists } from "../util/process.ts";
import type { AppTarget } from "./roles.ts";

/** How to use each package manager, for the ones installed. */
const PACKAGE_MANAGERS: readonly (readonly [command: string, usage: string])[] = [
  ["pacman", "pacman (install: sudo pacman -S <name>; update the whole system: sudo pacman -Syu)"],
  ["paru", "paru (AUR helper; install: paru -S <name>; paru alone updates everything)"],
  ["yay", "yay (AUR helper; install: yay -S <name>; yay alone updates everything)"],
  ["apt", "apt (install: sudo apt install <name>; update: sudo apt update && sudo apt upgrade)"],
  ["dnf", "dnf (install: sudo dnf install <name>; update: sudo dnf upgrade)"],
  ["zypper", "zypper (install: sudo zypper install <name>; update: sudo zypper update)"],
  ["flatpak", "flatpak (install: flatpak install <name>; update: flatpak update)"],
];

const EDITORS = ["nvim", "vim", "helix", "nano"] as const;

export interface CliToolFact {
  readonly name: string;
  readonly command: string;
}

export interface SystemFacts {
  readonly distribution?: string;
  readonly windowManager: string;
  readonly shell?: string;
  readonly terminal?: string;
  readonly browser?: string;
  readonly editor?: string;
  /** Usage lines of the installed package managers. */
  readonly packageManagers: readonly string[];
  /** Named CLI tools with their executable name (e.g. Antigravity CLI -> agy). */
  readonly cliTools?: readonly CliToolFact[];
}

const basename = (path: string) => path.split("/").at(-1) ?? path;

/** "firefox.desktop" → "firefox"; ["kitty", "-1"] → "kitty". */
export function programName(target: AppTarget | undefined): string | undefined {
  if (target === undefined) return undefined;
  const first = typeof target === "string" ? target.replace(/\.desktop$/, "") : target[0];
  return first ? basename(first) : undefined;
}

export function parseOsRelease(text: string): string | undefined {
  const m = /^PRETTY_NAME="?([^"\n]+)"?$/m.exec(text) ?? /^NAME="?([^"\n]+)"?$/m.exec(text);
  return m?.[1];
}

export async function gatherSystemFacts(options: {
  readonly windowManager: string;
  readonly apps: Readonly<Record<string, AppTarget>>;
  readonly cliTools?: readonly CliToolFact[];
  readonly env?: NodeJS.ProcessEnv;
  readonly exists?: (command: string) => Promise<boolean>;
  readonly osRelease?: () => Promise<string>;
}): Promise<SystemFacts> {
  const env = options.env ?? process.env;
  const exists = options.exists ?? commandExists;
  const osRelease = options.osRelease ?? (() => readFile("/etc/os-release", "utf8"));
  const [release, managers, editors] = await Promise.all([
    osRelease().catch(() => ""),
    Promise.all(PACKAGE_MANAGERS.map(async ([command]) => exists(command))),
    Promise.all(EDITORS.map((editor) => exists(editor))),
  ]);
  const configuredEditor = env.VISUAL || env.EDITOR;
  const editor = configuredEditor
    ? basename(configuredEditor.split(/\s+/)[0] ?? "")
    : EDITORS.find((_, i) => editors[i]);
  const distribution = parseOsRelease(release);
  const shell = env.SHELL ? basename(env.SHELL) : undefined;
  const terminal = programName(options.apps.terminal);
  const browser = programName(options.apps.browser);
  return {
    windowManager: options.windowManager,
    packageManagers: PACKAGE_MANAGERS.filter((_, i) => managers[i]).map(([, usage]) => usage),
    ...(distribution ? { distribution } : {}),
    ...(shell ? { shell } : {}),
    ...(terminal ? { terminal } : {}),
    ...(browser ? { browser } : {}),
    ...(editor ? { editor } : {}),
    ...(options.cliTools?.length ? { cliTools: options.cliTools } : {}),
  };
}

export function describeSystem(facts: SystemFacts): string {
  const parts = [
    facts.distribution ?? "Linux",
    `window manager ${facts.windowManager}`,
    facts.shell && `shell ${facts.shell}`,
    facts.terminal && `terminal ${facts.terminal} (the app "terminal")`,
    facts.browser && `browser ${facts.browser} (the app "browser")`,
    facts.editor && `text editor ${facts.editor}`,
  ].filter(Boolean);
  const lines = [`System: ${parts.join("; ")}.`];
  if (facts.packageManagers.length)
    lines.push(`Package managers: ${facts.packageManagers.join("; ")}.`);
  if (facts.cliTools?.length) {
    const formatted = facts.cliTools.map((t) => `${t.name} (run "${t.command}")`).join("; ");
    lines.push(`CLI tools: ${formatted}.`);
  }
  return lines.join("\n");
}
