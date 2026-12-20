import { loadConfig } from "../config/load.ts";
import { ConfigSchema } from "../config/schema.ts";
import type { Colors } from "./format.ts";

/** Bar colours from the settings; the defaults if the settings can't be read, so the bar works. */
export async function loadColors(): Promise<Colors> {
  try {
    return (await loadConfig()).ui.colors;
  } catch {
    return ConfigSchema.shape.ui.parse(undefined).colors;
  }
}
