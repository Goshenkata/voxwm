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
  throw new Error("the daemon did not start; see ~/.local/state/voxwm/daemon.log");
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
  });

program
  .command("windows")
  .description("list the open windows on each workspace")
  .action(async () => {
    const { windowsText } = await import("./daemon/tools.ts");
    console.log(await windowsText());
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
