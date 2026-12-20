/**
 * `voxwm browser install`: builds the extension for each browser and registers the native
 * messaging host with them. With `chromiumFlags`, also adds remote debugging (page control) and
 * the unpacked extension to ~/.config/chromium-flags.conf.
 */
import { createHash } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { paths } from "../config/paths.ts";
import { run } from "../util/process.ts";

const SOURCE = fileURLToPath(new URL("../../extension/", import.meta.url));
const MAIN = fileURLToPath(new URL("../main.ts", import.meta.url));
export const HOST_NAME = "voxwm";
export const FIREFOX_ID = "voxwm@voxwm.local";
/** Firefox's system-wide add-on folder: the one place Arch's Firefox accepts unsigned add-ons. */
export const FIREFOX_SYSTEM_DIR =
  "/usr/lib/mozilla/extensions/{ec8030f7-c20a-464f-9b0e-13a3a9e97384}";

/** Chromium derives an unpacked extension's id from the public key in its manifest. */
export function chromiumExtensionId(publicKeyBase64: string): string {
  const hash = createHash("sha256").update(Buffer.from(publicKeyBase64, "base64")).digest("hex");
  return [...hash.slice(0, 32)]
    .map((c) => String.fromCharCode(97 + Number.parseInt(c, 16)))
    .join("");
}

async function buildExtension(browser: "chromium" | "firefox", out: string): Promise<void> {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  await copyFile(join(SOURCE, `manifest.${browser}.json`), join(out, "manifest.json"));
  await copyFile(join(SOURCE, "background.js"), join(out, "background.js"));
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Adds lines that are not there yet; returns the ones added. */
async function ensureLines(path: string, lines: readonly string[]): Promise<string[]> {
  const current = await readFile(path, "utf8").catch(() => "");
  const missing = lines.filter((line) => !current.split("\n").includes(line));
  if (missing.length) {
    const prefix = current && !current.endsWith("\n") ? "\n" : "";
    await writeFile(path, `${current}${prefix}${missing.join("\n")}\n`);
  }
  return missing;
}

export interface InstallResult {
  readonly chromiumDir: string;
  readonly chromiumId: string;
  readonly firefoxXpi: string;
  readonly flagsAdded: readonly string[];
}

export async function installBrowserBridge({
  chromiumFlags = false,
  debugPort = 9222,
}: {
  chromiumFlags?: boolean;
  debugPort?: number;
} = {}): Promise<InstallResult> {
  const base = join(paths.dataDir(), "extension");
  const chromiumDir = join(base, "chromium");
  const firefoxDir = join(base, "firefox");
  await buildExtension("chromium", chromiumDir);
  await buildExtension("firefox", firefoxDir);
  const firefoxXpi = join(base, "voxwm-firefox.xpi");
  await rm(firefoxXpi, { force: true });
  await run("bsdtar", [
    "--format",
    "zip",
    "-cf",
    firefoxXpi,
    "-C",
    firefoxDir,
    "manifest.json",
    "background.js",
  ]);

  // The browsers start this script; it runs `voxwm browser-host` with this Node.
  const hostScript = join(paths.dataDir(), "browser-host");
  await writeFile(
    hostScript,
    `#!/bin/sh\nexec "${process.execPath}" "${MAIN}" browser-host "$@"\n`,
  );
  await chmod(hostScript, 0o755);

  const manifest = JSON.parse(await readFile(join(SOURCE, "manifest.chromium.json"), "utf8"));
  const chromiumId = chromiumExtensionId(manifest.key);
  const description = "voxwm voice control: tab bridge";
  for (const config of ["chromium", "google-chrome"]) {
    await writeJson(
      join(homedir(), ".config", config, "NativeMessagingHosts", `${HOST_NAME}.json`),
      {
        name: HOST_NAME,
        description,
        path: hostScript,
        type: "stdio",
        allowed_origins: [`chrome-extension://${chromiumId}/`],
      },
    );
  }
  await writeJson(join(homedir(), ".mozilla", "native-messaging-hosts", `${HOST_NAME}.json`), {
    name: HOST_NAME,
    description,
    path: hostScript,
    type: "stdio",
    allowed_extensions: [FIREFOX_ID],
  });

  const flagsAdded = chromiumFlags
    ? await ensureLines(
        join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "chromium-flags.conf"),
        [
          `--remote-debugging-port=${debugPort}`,
          "--remote-debugging-address=127.0.0.1",
          `--load-extension=${chromiumDir}`,
        ],
      )
    : [];
  return { chromiumDir, chromiumId, firefoxXpi, flagsAdded };
}
