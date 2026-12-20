/**
 * Apps by role, taken from the desktop's own settings so voxwm opens the same programs your keys
 * and links do: "terminal" is the window manager's `$term` (what `$mod+Return` runs), "browser" the
 * XDG default web browser. The `apps` section of the settings overrides either.
 */
import { run } from "../util/process.ts";

export type AppTarget = string | readonly string[];

export interface RoleSources {
  /** `set $name value` variables from the window manager's config. */
  wmVariables(signal?: AbortSignal): Promise<Readonly<Record<string, string>>>;
  /** The default browser's desktop entry id, e.g. "firefox.desktop". */
  defaultBrowser(signal?: AbortSignal): Promise<string | undefined>;
}

/** Parses `set $name value` lines, expanding variables used inside values. */
export function parseWmVariables(config: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const line of config.split("\n")) {
    const m = /^\s*set\s+\$(\w+)\s+(.+?)\s*$/.exec(line);
    if (!m?.[1] || !m[2]) continue;
    vars[m[1]] = m[2].replace(/\$(\w+)/g, (whole, name: string) => vars[name] ?? whole);
  }
  return vars;
}

/** The role apps the desktop names; empty for any it doesn't. */
export async function systemApps(
  sources: RoleSources,
  signal?: AbortSignal,
): Promise<Record<string, AppTarget>> {
  const [vars, browser] = await Promise.all([
    sources.wmVariables(signal).catch(() => ({}) as Record<string, string>),
    sources.defaultBrowser(signal).catch(() => undefined),
  ]);
  const apps: Record<string, AppTarget> = {};
  const term = vars.term?.split(/\s+/).filter(Boolean);
  if (term?.length) apps.terminal = term;
  if (browser) apps.browser = browser;
  return apps;
}

export async function xdgDefaultBrowser(signal?: AbortSignal): Promise<string | undefined> {
  const out = await run("xdg-settings", ["get", "default-web-browser"], signal ? { signal } : {});
  return out.toString().trim() || undefined;
}
