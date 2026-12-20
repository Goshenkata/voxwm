import { loadConfig } from "../config/load.ts";
import { paths } from "../config/paths.ts";
import { errorMessage } from "../core/types.ts";
import { listen } from "../ipc/server.ts";
import { createDaemon } from "./compose.ts";

export interface RunOptions {
  readonly dryRun?: boolean | undefined;
  readonly foreground?: boolean | undefined;
  readonly listen?: boolean | undefined;
}

export async function runDaemon(options: RunOptions): Promise<void> {
  const config = await loadConfig();
  const { daemon, log, desktop, closeLog } = await createDaemon(config, {
    dryRun: options.dryRun ?? false,
    foreground: options.foreground ?? false,
  });
  const server = await listen(paths.socket(), daemon);
  log.info({ desktop: desktop.id, socket: paths.socket() }, "voxwm started");

  let stopping = false;
  const shutdown = async (reason: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ reason }, "shutting down");
    server.close();
    await daemon.shutdown();
    log.flush();
    await closeLog();
    process.exit(0);
  };
  daemon.onQuit(() => void shutdown("quit requested"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("unhandledRejection", (error) =>
    log.error({ err: error }, `unhandled: ${errorMessage(error)}`),
  );

  if (options.listen || config.ui.listen_on_start) await daemon.startListening();
}
