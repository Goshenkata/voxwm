/**
 * `voxwm vscode install`: copies the companion extension into VS Code's extensions folder, where
 * VS Code finds it at its next start. A copy, not a symlink, so a moved checkout can't break it.
 */
import { cp, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expandHome } from "../config/paths.ts";

const SOURCE = fileURLToPath(new URL("../../extension-vscode/", import.meta.url));
const FILES = ["package.json", "extension.js"];

export interface VsCodeInstall {
  readonly dir: string;
  readonly version: string;
}

export async function installVsCodeExtension(extensionsDir: string): Promise<VsCodeInstall> {
  const root = expandHome(extensionsDir);
  const manifest = JSON.parse(await readFile(join(SOURCE, "package.json"), "utf8")) as {
    publisher: string;
    name: string;
    version: string;
  };
  const id = `${manifest.publisher}.${manifest.name}`;
  const dir = join(root, `${id}-${manifest.version}`);
  await mkdir(root, { recursive: true });
  // Older copies of this extension go; other extensions are never touched.
  for (const entry of await readdir(root))
    if (entry.startsWith(`${id}-`)) await rm(join(root, entry), { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  for (const file of FILES) await cp(join(SOURCE, file), join(dir, file));
  return { dir, version: manifest.version };
}
