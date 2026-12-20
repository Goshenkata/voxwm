#!/usr/bin/env node
/**
 * voxwm command line. Client commands (toggle, status, run…) talk to the daemon over its socket
 * and load nothing heavy, so key bindings and the bar stay fast.
 */
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Command, InvalidArgumentError, Option } from "commander";
import { paths } from "./config/paths.ts";
import { errorMessage } from "./core/types.ts";
import { NotRunningError, request, subscribe } from "./ipc/client.ts";
import type { Request } from "./ipc/protocol.ts";
import { FORMAT_NAMES, FORMATTERS, type FormatName } from "./status/format.ts";

const program = new Command("voxwm")
  .description("Local voice control for i3 and Sway.")
  .showHelpAfterError();

/** Starts the daemon in the background and waits until its socket answers. */
async function startDaemon(): Promise<void> {
  const main = fileURLToPath(import.meta.url);
  spawn(process.execPath, [main, "daemon"], { detached: true, stdio: "ignore" }).unref();
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    try {
      await request(paths.socket(), { cmd: "status" }, 1_000);
      return;
    } catch (error) {
      if (!(error instanceof NotRunningError)) throw error;
    }
  }
  throw new Error(
    "the daemon did not start; see `journalctl --user -t voxwm` (or ~/.local/state/voxwm/daemon.log if log.journal is false)",
  );
}

async function send(message: Exclude<Request, { cmd: "subscribe" }>, autostart = false) {
  try {
    return await request(paths.socket(), message);
  } catch (error) {
    if (!(autostart && error instanceof NotRunningError)) throw error;
    await startDaemon();
    return request(paths.socket(), message);
  }
}

async function printResponse(message: Exclude<Request, { cmd: "subscribe" }>, autostart = false) {
  const response = await send(message, autostart);
  if (!response.ok) throw new Error(response.error);
  console.log(response.detail ?? FORMATTERS.plain(response.status));
}

program
  .command("daemon")
  .description("run the voice daemon (normally started by `voxwm toggle` or your WM config)")
  .option("--dry-run", "log desktop actions instead of performing them")
  .option("--foreground", "log to the terminal")
  .option("--listen", "start listening immediately")
  .action(async (options: { dryRun?: boolean; foreground?: boolean; listen?: boolean }) => {
    const { runDaemon } = await import("./daemon/run.ts");
    await runDaemon(options);
  });

for (const [name, description] of [
  ["toggle", "switch listening on or off (starts the daemon if needed)"],
  ["on", "start listening (starts the daemon if needed)"],
  ["off", "stop listening and close the microphone"],
  ["stop", "cancel the running command"],
  ["quit", "stop the daemon"],
] as const) {
  program
    .command(name)
    .description(description)
    .action(() => printResponse({ cmd: name }, name === "toggle" || name === "on"));
}

program
  .command("restart")
  .description("restart the daemon, e.g. after editing the settings")
  .action(async () => {
    const wasListening = await request(paths.socket(), { cmd: "quit" })
      .then((r) => r.ok && r.status.phase !== "off")
      .catch(() => false);
    await sleep(300);
    await startDaemon();
    if (wasListening) await request(paths.socket(), { cmd: "on" });
    console.log("restarted");
  });

program
  .command("run")
  .description("run text as if it had been spoken")
  .argument("<text...>")
  .action((words: string[]) => printResponse({ cmd: "run", text: words.join(" ") }, true));

program
  .command("confirm")
  .description("answer a pending confirmation")
  .argument("<answer>", "yes or no", (value) => {
    if (value !== "yes" && value !== "no") throw new InvalidArgumentError("yes or no");
    return value === "yes";
  })
  .action((answer: boolean) => printResponse({ cmd: "confirm", answer }));

program
  .command("status")
  .description("print the daemon's state, for status bars")
  .addOption(new Option("--format <name>", "output format").choices(FORMAT_NAMES).default("plain"))
  .option("--follow", "print again on every change; keeps running while the daemon restarts")
  .action(async (options: { format: FormatName; follow?: boolean }) => {
    const { loadColors } = await import("./status/colors.ts");
    const colors = await loadColors();
    const format = FORMATTERS[options.format];
    if (!options.follow) {
      const response = await request(paths.socket(), { cmd: "status" }).catch(() => undefined);
      console.log(format(response?.ok ? response.status : undefined, colors));
      return;
    }
    let last = "";
    const print = (line: string) => {
      if (line !== last) console.log(line);
      last = line;
    };
    for (;;) {
      await subscribe(paths.socket(), (status) => print(format(status, colors))).catch(() => {});
      print(format(undefined, colors));
      await sleep(2_000);
    }
  });

program
  .command("plan")
  .description("show what a command would do, without the daemon or doing it")
  .argument("<text...>")
  .action(async (words: string[]) => {
    const { planText } = await import("./daemon/tools.ts");
    console.log(JSON.stringify(await planText(words.join(" ")), null, 2));
    // A connection to Chromium's debugging port would otherwise keep this one-shot command alive.
    process.exit(0);
  });

program
  .command("view")
  .description("print what the planner sees: system, workspaces, windows and their details")
  .action(async () => {
    const { viewText } = await import("./daemon/tools.ts");
    console.log(await viewText());
    process.exit(0);
  });

program
  .command("windows")
  .description("list the open windows on each workspace")
  .action(async () => {
    const { windowsText } = await import("./daemon/tools.ts");
    console.log(await windowsText());
  });

const vscodeCommand = program.command("vscode").description("the VS Code companion extension");

vscodeCommand
  .command("install")
  .description("pack the companion extension and install it with `code --install-extension`")
  .option("--code <command>", "VS Code's command (codium, code-oss…)", "code")
  .option("--extensions-dir <dir>", "another extensions folder, for a throwaway profile")
  .action(async (options: { code: string; extensionsDir?: string }) => {
    const { installVsCodeExtension } = await import("./integrations/vscode-install.ts");
    const result = await installVsCodeExtension(options);
    console.log(`Installed ${result.id} ${result.version} from ${result.vsix}`);
    console.log("Reload open VS Code windows ('Developer: Reload Window') to start it there.");
  });

const browserCommand = program.command("browser").description("the browser extension bridge");

browserCommand
  .command("install")
  .description("build the extensions and register voxwm with Chromium and Firefox")
  .option(
    "--chromium-flags",
    "also enable remote debugging and load the extension in chromium-flags.conf",
  )
  .action(async (options: { chromiumFlags?: boolean }) => {
    const { installBrowserBridge, FIREFOX_SYSTEM_DIR, FIREFOX_ID } = await import(
      "./browser/install.ts"
    );
    const result = await installBrowserBridge({ chromiumFlags: options.chromiumFlags ?? false });
    console.log(`Chromium extension: ${result.chromiumDir} (id ${result.chromiumId})`);
    for (const line of result.flagsAdded) console.log(`  added to chromium-flags.conf: ${line}`);
    console.log(`Firefox extension:  ${result.firefoxXpi}`);
    console.log("To install it in Firefox (unsigned add-ons load only from the system folder):");
    console.log(
      `  sudo install -Dm644 ${result.firefoxXpi} "${FIREFOX_SYSTEM_DIR}/${FIREFOX_ID}.xpi"`,
    );
  });

browserCommand
  .command("tabs")
  .description("list the tabs of the connected browsers")
  .action(async () => {
    const { NativeTabSource } = await import("./browser/bridge.ts");
    const { paths } = await import("./config/paths.ts");
    const tabs = await new NativeTabSource(paths.browserSocketDir()).tabs(
      AbortSignal.timeout(5_000),
    );
    if (tabs.length === 0) console.log("no browser connected");
    for (const t of tabs)
      console.log(
        `${t.browser} ${t.windowFocused ? "*" : " "}${t.active ? ">" : " "} ${t.index + 1}. ${t.title}  ${t.url}`,
      );
  });

program
  .command("browser-host", { hidden: true })
  .description("native messaging host; started by the browser extension")
  .allowUnknownOption()
  .argument("[args...]")
  .action(async () => {
    const { appendFile, mkdir } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { paths } = await import("./config/paths.ts");
    const { runHost } = await import("./browser/host.ts");
    const logFile = join(paths.stateDir(), "browser-host.log");
    await mkdir(paths.stateDir(), { recursive: true });
    const log = (message: string) =>
      void appendFile(logFile, `${new Date().toISOString()} [${process.pid}] ${message}\n`).catch(
        () => {},
      );
    try {
      await runHost({ input: process.stdin, write: (chunk) => process.stdout.write(chunk), log });
    } catch (error) {
      log(`stopped: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  });

const audioCommand = program
  .command("audio")
  .description("PipeWire acoustic echo cancellation (AEC) setup");

audioCommand
  .command("install-aec")
  .description("install PipeWire WebRTC AEC3 drop-in so speaker audio does not trigger voxwm")
  .option("--restart", "restart PipeWire user services immediately")
  .action(async (options: { restart?: boolean }) => {
    const { loadConfig } = await import("./config/load.ts");
    const { installAecConfig } = await import("./audio/aec.ts");
    const config = await loadConfig().catch(() => undefined);
    const result = await installAecConfig({
      sourceName: config?.audio.echo_cancel.source,
      restart: options.restart ?? false,
    });
    console.log(`Echo-cancel config: ${result.path} (source ${result.source})`);
    if (result.restarted) {
      console.log("Restarted PipeWire user services.");
    } else {
      console.log("Apply it with: systemctl --user restart pipewire pipewire-pulse");
    }
  });

audioCommand
  .command("uninstall-aec")
  .description("remove the PipeWire WebRTC AEC3 drop-in installed by voxwm")
  .option("--restart", "restart PipeWire user services immediately")
  .action(async (options: { restart?: boolean }) => {
    const { uninstallAecConfig } = await import("./audio/aec.ts");
    const result = await uninstallAecConfig({ restart: options.restart ?? false });
    console.log(
      result.removed
        ? `Removed: ${result.path}`
        : `Nothing to remove (${result.path} does not exist)`,
    );
    if (result.restarted) console.log("Restarted PipeWire user services.");
  });

program
  .command("transcribe")
  .description("run an audio file through voice detection and Whisper")
  .argument("<file>")
  .action(async (file: string) => {
    const { transcribeFile } = await import("./daemon/tools.ts");
    for await (const line of transcribeFile(file)) console.log(line);
  });

program
  .command("fetch-models")
  .description("download the Silero voice-detection model")
  .action(async () => {
    const { fetchModels } = await import("./daemon/tools.ts");
    console.log(await fetchModels());
  });

program
  .command("doctor")
  .description("check tools, servers and models")
  .action(async () => {
    const { doctor } = await import("./daemon/tools.ts");
    process.exitCode = (await doctor()) ? 0 : 1;
  });

program
  .command("config")
  .description("print the settings file path, creating it from the example if missing")
  .action(async () => {
    const { ensureConfigFile } = await import("./config/load.ts");
    const created = await ensureConfigFile();
    console.log(`${paths.configFile()}${created ? " (created)" : ""}`);
  });

program.parseAsync().catch((error: unknown) => {
  console.error(`voxwm: ${errorMessage(error)}`);
  process.exitCode = 1;
});
