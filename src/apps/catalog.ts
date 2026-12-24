/**
 * Installed applications, from XDG desktop entries plus the `apps` aliases in the settings.
 * Launching goes through `gio launch`, which runs the entry as the desktop would.
 */
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { launchDetached } from "../util/process.ts";

export interface AppEntry {
  /** Desktop entry id, e.g. "firefox.desktop", or the alias for a configured command. */
  readonly id: string;
  readonly name: string;
  readonly keywords: readonly string[];
  /** For an alias of a desktop entry: that entry's id. */
  readonly desktopId?: string;
  /** StartupWMClass: the class (X11) or app id (Wayland) its windows carry, if the entry says. */
  readonly windowClass?: string;
  readonly launch:
    | { readonly kind: "desktop"; readonly path: string }
    | { readonly kind: "command"; readonly argv: readonly string[] };
}

export interface AppCatalog {
  find(query: string): AppEntry | undefined;
  /** Display names, for the planner's context. */
  names(): string[];
  /**
   * Names the windows of the app called `query` may carry ("terminal" → "kitty"), for finding an
   * open window by role or app name; empty when no app is called that.
   */
  windowNames(query: string): string[];
  launch(app: AppEntry): void;
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** What people say → the app's own name. */
const SPOKEN_NAMES: Readonly<Record<string, string>> = {
  "vs code": "visual studio code",
  vscode: "visual studio code",
};

/** Parses the [Desktop Entry] group of a .desktop file; undefined for hidden or non-app entries. */
export function parseDesktopEntry(id: string, path: string, text: string): AppEntry | undefined {
  const fields = new Map<string, string>();
  let inMain = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      inMain = trimmed === "[Desktop Entry]";
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (inMain && eq > 0) fields.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
  }
  if (fields.get("Type") !== "Application") return undefined;
  if (fields.get("NoDisplay") === "true" || fields.get("Hidden") === "true") return undefined;
  const name = fields.get("Name");
  if (!name) return undefined;
  const keywords = [fields.get("GenericName") ?? "", ...(fields.get("Keywords") ?? "").split(";")]
    .map((k) => k.trim())
    .filter(Boolean);
  const windowClass = fields.get("StartupWMClass");
  return {
    id,
    name,
    keywords,
    ...(windowClass ? { windowClass } : {}),
    launch: { kind: "desktop", path },
  };
}

function applicationDirs(env: NodeJS.ProcessEnv): string[] {
  const dataHome = env.XDG_DATA_HOME || join(homedir(), ".local/share");
  const dataDirs = (env.XDG_DATA_DIRS || "/usr/local/share:/usr/share").split(":").filter(Boolean);
  return [dataHome, ...dataDirs].map((dir) => join(dir, "applications"));
}

export class DesktopAppCatalog implements AppCatalog {
  readonly #apps: readonly AppEntry[];

  constructor(apps: readonly AppEntry[]) {
    this.#apps = apps;
  }

  /** Scans desktop entries; earlier directories win, as in the XDG spec. Aliases come first. */
  static async load(
    aliases: Readonly<Record<string, string | readonly string[]>>,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<DesktopAppCatalog> {
    const byId = new Map<string, AppEntry>();
    for (const dir of applicationDirs(env)) {
      let files: string[];
      try {
        files = await readdir(dir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith(".desktop") || byId.has(file)) continue;
        const path = join(dir, file);
        const entry = parseDesktopEntry(file, path, await readFile(path, "utf8").catch(() => ""));
        if (entry) byId.set(file, entry);
      }
    }
    const aliasEntries: AppEntry[] = [];
    for (const [alias, target] of Object.entries(aliases)) {
      if (typeof target === "string") {
        const entry = byId.get(target.endsWith(".desktop") ? target : `${target}.desktop`);
        if (entry) aliasEntries.push({ ...entry, id: alias, name: alias, desktopId: entry.id });
      } else {
        aliasEntries.push({
          id: alias,
          name: alias,
          keywords: [],
          launch: { kind: "command", argv: target },
        });
      }
    }
    return new DesktopAppCatalog([...aliasEntries, ...byId.values()]);
  }

  find(query: string): AppEntry | undefined {
    const q = SPOKEN_NAMES[norm(query)] ?? norm(query);
    if (!q) return undefined;
    const tests: ((app: AppEntry) => boolean)[] = [
      (a) => norm(a.name) === q,
      (a) =>
        norm(a.id.replace(/\.desktop$/, ""))
          .split(" ")
          .at(-1) === q,
      (a) => norm(a.name).startsWith(`${q} `) || norm(a.name).split(" ").includes(q),
      (a) => a.keywords.some((k) => norm(k) === q),
    ];
    for (const test of tests) {
      const hit = this.#apps.find(test);
      if (hit) return hit;
    }
    return undefined;
  }

  names(): string[] {
    return [...new Set(this.#apps.map((a) => a.name))];
  }

  windowNames(query: string): string[] {
    const app = this.find(query);
    if (!app) return [];
    const stem = (id: string) => id.replace(/\.desktop$/, "");
    const names = [
      app.windowClass,
      app.desktopId && stem(app.desktopId),
      app.launch.kind === "command" ? app.launch.argv[0]?.split("/").at(-1) : stem(app.id),
      app.name,
    ];
    return [...new Set(names.filter((n): n is string => Boolean(n)).map((n) => n.toLowerCase()))];
  }

  launch(app: AppEntry): void {
    if (app.launch.kind === "desktop") launchDetached("gio", ["launch", app.launch.path]);
    else {
      const [command, ...args] = app.launch.argv;
      if (command) launchDetached(command, args);
    }
  }
}
