import { copyFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { z } from "zod";
import { expandHome, paths } from "./paths.ts";
import { type Config, ConfigSchema } from "./schema.ts";

export const EXAMPLE_CONFIG = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "config.example.yaml",
);

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** YAML reads a key with nothing after it (or only comments) as null; treat that as unset. */
function dropNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dropNulls);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== null)
      .map(([k, v]) => [k, dropNulls(v)]),
  );
}

/** Validates parsed YAML and resolves paths. Exported for tests. */
export function parseConfig(raw: unknown, source = "config"): Config {
  const result = ConfigSchema.safeParse(dropNulls(raw ?? {}));
  if (!result.success) {
    throw new ConfigError(`Invalid settings in ${source}:\n${z.prettifyError(result.error)}`);
  }
  const config = result.data;
  return {
    ...config,
    audio: config.audio.save_clips.dir
      ? {
          ...config.audio,
          save_clips: {
            ...config.audio.save_clips,
            dir: expandHome(config.audio.save_clips.dir),
          },
        }
      : config.audio,
    vad: { ...config.vad, model: expandHome(config.vad.model) },
    integrations: {
      ...config.integrations,
      sessions: {
        ...config.integrations.sessions,
        claude_code: {
          ...config.integrations.sessions.claude_code,
          dir: expandHome(config.integrations.sessions.claude_code.dir),
        },
        claude_desktop: {
          ...config.integrations.sessions.claude_desktop,
          dir: expandHome(config.integrations.sessions.claude_desktop.dir),
          config_dir: expandHome(config.integrations.sessions.claude_desktop.config_dir),
        },
        gemini_cli: {
          ...config.integrations.sessions.gemini_cli,
          dir: expandHome(config.integrations.sessions.gemini_cli.dir),
        },
        agy: {
          ...config.integrations.sessions.agy,
          dir: expandHome(config.integrations.sessions.agy.dir),
        },
        antigravity_desktop: {
          ...config.integrations.sessions.antigravity_desktop,
          dir: expandHome(config.integrations.sessions.antigravity_desktop.dir),
          projects_dir: expandHome(config.integrations.sessions.antigravity_desktop.projects_dir),
        },
      },
    },
    log: config.log.file ? { ...config.log, file: expandHome(config.log.file) } : config.log,
  };
}

/** Creates the settings file from the example when it does not exist yet. */
export async function ensureConfigFile(file = paths.configFile()): Promise<boolean> {
  await mkdir(dirname(file), { recursive: true });
  try {
    await copyFile(EXAMPLE_CONFIG, file, 1 /* COPYFILE_EXCL: never overwrite */);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

export async function loadConfig(file = paths.configFile()): Promise<Config> {
  await ensureConfigFile(file);
  const text = await readFile(file, "utf8");
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (error) {
    throw new ConfigError(`${file} is not valid YAML: ${(error as Error).message}`);
  }
  return parseConfig(raw, file);
}

/** The server a model is served from: its own url, or the shared Ollama one. */
export function modelUrl(settings: { url?: string | undefined }, config: Config): string {
  return settings.url ?? config.ollama.url;
}
