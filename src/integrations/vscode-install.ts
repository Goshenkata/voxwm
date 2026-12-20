/**
 * `voxwm vscode install`: packs the companion extension as a .vsix and installs it with VS Code's
 * own `code --install-extension`. A folder copied into the extensions folder by hand isn't enough:
 * VS Code keeps its own list of installed extensions (extensions.json) and marks an unlisted folder
 * as removed at its next start.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expandHome, paths } from "../config/paths.ts";
import { run as runCommand } from "../util/process.ts";

const SOURCE = fileURLToPath(new URL("../../extension-vscode/", import.meta.url));
const FILES = ["package.json", "extension.js"];

interface Manifest {
  readonly publisher: string;
  readonly name: string;
  readonly version: string;
  readonly displayName?: string;
  readonly description?: string;
  readonly engines: { readonly vscode: string };
}

export interface VsCodeInstall {
  readonly id: string;
  readonly version: string;
  readonly vsix: string;
}

export type CommandRunner = (command: string, args: readonly string[]) => Promise<unknown>;

export interface VsCodeInstallOptions {
  /** VS Code's command, `code` (or `codium`, `code-oss`). */
  readonly code?: string;
  /** Another extensions folder, for a throwaway profile. Left out: VS Code's own. */
  readonly extensionsDir?: string;
  /** Where the .vsix is written. */
  readonly outDir?: string;
  /** Runs a command; replaced in tests. */
  readonly run?: CommandRunner;
}

const escapeXml = (text: string) => text.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);

const CONTENT_TYPES = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json"/>
  <Default Extension=".js" ContentType="application/javascript"/>
  <Default Extension=".vsixmanifest" ContentType="text/xml"/>
</Types>
`;

function vsixManifest(m: Manifest): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${escapeXml(m.name)}" Version="${escapeXml(m.version)}" Publisher="${escapeXml(m.publisher)}"/>
    <DisplayName>${escapeXml(m.displayName ?? m.name)}</DisplayName>
    <Description xml:space="preserve">${escapeXml(m.description ?? "")}</Description>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${escapeXml(m.engines.vscode)}"/>
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>
  </Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
  </Assets>
</PackageManifest>
`;
}

/** Packs the extension as a .vsix: a zip with a manifest, and the files under extension/. */
export async function buildVsix(
  outDir: string,
  run: CommandRunner = runCommand,
): Promise<{ manifest: Manifest; vsix: string }> {
  const manifest = JSON.parse(await readFile(join(SOURCE, "package.json"), "utf8")) as Manifest;
  const stage = await mkdtemp(join(tmpdir(), "voxwm-vsix-"));
  try {
    await mkdir(join(stage, "extension"));
    for (const file of FILES)
      await writeFile(join(stage, "extension", file), await readFile(join(SOURCE, file)));
    await writeFile(join(stage, "[Content_Types].xml"), CONTENT_TYPES);
    await writeFile(join(stage, "extension.vsixmanifest"), vsixManifest(manifest));
    await mkdir(outDir, { recursive: true });
    const vsix = join(outDir, `${manifest.publisher}.${manifest.name}-${manifest.version}.vsix`);
    await rm(vsix, { force: true });
    await run("bsdtar", [
      "--format",
      "zip",
      "-cf",
      vsix,
      "-C",
      stage,
      "[Content_Types].xml",
      "extension.vsixmanifest",
      ...FILES.map((file) => `extension/${file}`),
    ]);
    return { manifest, vsix };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function installVsCodeExtension(
  options: VsCodeInstallOptions = {},
): Promise<VsCodeInstall> {
  const run = options.run ?? runCommand;
  const outDir = options.outDir ?? join(paths.dataDir(), "extension");
  const { manifest, vsix } = await buildVsix(outDir, run);
  const dirArgs = options.extensionsDir
    ? ["--extensions-dir", expandHome(options.extensionsDir)]
    : [];
  await run(options.code ?? "code", [...dirArgs, "--install-extension", vsix, "--force"]);
  return { id: `${manifest.publisher}.${manifest.name}`, version: manifest.version, vsix };
}
