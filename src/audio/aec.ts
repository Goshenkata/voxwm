/**
 * PipeWire acoustic echo cancellation (WebRTC AEC3) drop-in installer and live node probe.
 * Subtracts speaker playback from the microphone before Silero VAD and STT see it.
 */
import { execFile, spawn } from "node:child_process";
import { access, mkdir, unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";

const execFileAsync = promisify(execFile);

export const DEFAULT_AEC_SOURCE = "voxwm_echo_cancel_source";
export const AEC_CONF_FILENAME = "60-voxwm-echo-cancel.conf";

const AEC_PLUGIN_PATHS = [
  "/usr/lib/pipewire-0.3/libpipewire-module-echo-cancel.so",
  "/usr/lib/spa-0.2/aec/libspa-aec-webrtc.so",
] as const;

export interface AudioNodeProbe {
  /** True when a PipeWire node with `node.name === name` is currently registered. */
  hasSource(name: string, signal?: AbortSignal): Promise<boolean>;
}

const PwDumpObject = z.object({
  info: z
    .object({
      props: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});

/** Extracts `node.name` entries from `pw-dump` JSON output. */
export function parsePwDumpNodeNames(stdout: string): Set<string> {
  const names = new Set<string>();
  const parsed: unknown = JSON.parse(stdout);
  if (!Array.isArray(parsed)) return names;
  for (const item of parsed) {
    const obj = PwDumpObject.safeParse(item);
    const nodeName = obj.success ? obj.data.info?.props?.["node.name"] : undefined;
    if (typeof nodeName === "string" && nodeName.length > 0) names.add(nodeName);
  }
  return names;
}

/** Queries PipeWire via `pw-dump` to check if an echo-cancelled source exists. */
export class PwDumpNodeProbe implements AudioNodeProbe {
  readonly #timeoutMs: number;

  constructor(timeoutMs = 1_500) {
    this.#timeoutMs = timeoutMs;
  }

  async hasSource(name: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const timeout = AbortSignal.timeout(this.#timeoutMs);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const { stdout } = await execFileAsync("pw-dump", [], {
        signal: combined,
        maxBuffer: 16 * 1024 * 1024,
      });
      return parsePwDumpNodeNames(stdout).has(name);
    } catch {
      return false;
    }
  }
}

export function pipewireAecConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const configHome = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return join(configHome, "pipewire", "pipewire.conf.d", AEC_CONF_FILENAME);
}

export interface AecConfigOptions {
  readonly sourceName?: string | undefined;
}

export interface EchoCancelSession {
  stop(): Promise<void>;
}

export interface EchoCancelRunner {
  /** Starts an on-demand PipeWire AEC client and resolves once its source node is ready. */
  start(source: string, signal?: AbortSignal): Promise<EchoCancelSession>;
}

function echoCancelModuleBlock(source: string): string {
  return `  {
    name = libpipewire-module-echo-cancel
    flags = [ ifexists nofail ]
    args = {
      library.name = aec/libspa-aec-webrtc
      monitor.mode = true
      node.latency = 960/48000
      audio.rate = 48000
      aec.args = {
        webrtc.gain_control = false
        webrtc.noise_suppression = true
        webrtc.high_pass_filter = true
        webrtc.voice_detection = false
        webrtc.transient_suppression = false
        webrtc.mobile_mode = false
      }
      capture.props = {
        node.name = "voxwm_echo_cancel_capture"
        node.description = "voxwm Echo Cancel Capture"
        node.passive = true
      }
      source.props = {
        node.name = "${source}"
        node.description = "voxwm Echo-Cancelled Microphone"
        priority.session = 0
        priority.driver = 0
      }
      sink.props = {
        node.name = "voxwm_echo_cancel_monitor"
        node.description = "voxwm Echo Cancel Playback Monitor"
        node.passive = true
      }
    }
  }`;
}

/** Renders a PipeWire drop-in enabling WebRTC AEC3 in monitor mode (no app rerouting needed). */
export function renderAecConfig(options: AecConfigOptions = {}): string {
  const source = options.sourceName?.trim() || DEFAULT_AEC_SOURCE;
  return `# Installed by \`voxwm audio install-aec\`.
# Uses WebRTC AEC3 in monitor mode (taps the default sink's monitor automatically;
# no virtual playback sink or per-app rerouting needed).
context.modules = [
${echoCancelModuleBlock(source)}
]
`;
}

/** Renders a standalone \`pipewire -c\` client config so AEC only runs while voxwm is listening. */
export function renderAecClientConfig(options: AecConfigOptions = {}): string {
  const source = options.sourceName?.trim() || DEFAULT_AEC_SOURCE;
  return `context.properties = {
  log.level = 0
}
context.spa-libs = {
  audio.convert.* = audioconvert/libspa-audioconvert
  support.*       = support/libspa-support
}
context.modules = [
  { name = libpipewire-module-rt
    flags = [ ifexists nofail ]
  }
  { name = libpipewire-module-protocol-native }
  { name = libpipewire-module-client-node }
  { name = libpipewire-module-adapter }
${echoCancelModuleBlock(source)}
]
`;
}

/** Spawns a private \`pipewire -c\` WebRTC AEC3 client only while listening, leaving zero idle mic nodes when off. */
export class PipeWireAecRunner implements EchoCancelRunner {
  readonly #probe: AudioNodeProbe;
  readonly #readyTimeoutMs: number;
  #counter = 0;

  constructor(probe: AudioNodeProbe, readyTimeoutMs = 2_000) {
    this.#probe = probe;
    this.#readyTimeoutMs = readyTimeoutMs;
  }

  async start(source: string, signal?: AbortSignal): Promise<EchoCancelSession> {
    if (!(await hasPipeWireAecPlugins())) {
      throw new Error("PipeWire WebRTC AEC plugins are not installed");
    }
    const confPath = join(tmpdir(), `voxwm-aec-${process.pid}-${++this.#counter}.conf`);
    await writeFile(confPath, renderAecClientConfig({ sourceName: source }), {
      encoding: "utf8",
      mode: 0o600,
    });
    const proc = spawn("pipewire", ["-c", confPath], { stdio: ["ignore", "ignore", "pipe"] });
    const exited = new Promise<void>((resolve) => proc.once("close", () => resolve()));
    let stopped = false;
    const stop = async () => {
      if (stopped) return;
      stopped = true;
      if (proc.exitCode === null) proc.kill("SIGTERM");
      await exited;
      await unlink(confPath).catch(() => {});
    };

    const deadline = performance.now() + this.#readyTimeoutMs;
    while (performance.now() < deadline) {
      if (signal?.aborted || proc.exitCode !== null) {
        await stop();
        throw new Error("PipeWire AEC client stopped before becoming ready");
      }
      if (await this.#probe.hasSource(source, signal)) {
        return { stop };
      }
      await sleep(50, undefined, signal ? { signal } : undefined).catch(() => {});
    }
    await stop();
    throw new Error(
      `PipeWire AEC source "${source}" did not appear within ${this.#readyTimeoutMs}ms`,
    );
  }
}

export async function hasPipeWireAecPlugins(): Promise<boolean> {
  for (const file of AEC_PLUGIN_PATHS) {
    const ok = await access(file).then(
      () => true,
      () => false,
    );
    if (!ok) return false;
  }
  return true;
}

export async function installAecConfig(
  options: AecConfigOptions & {
    readonly path?: string | undefined;
    readonly restart?: boolean | undefined;
  } = {},
): Promise<{ readonly path: string; readonly source: string; readonly restarted: boolean }> {
  const filePath = options.path ?? pipewireAecConfigPath();
  const source = options.sourceName?.trim() || DEFAULT_AEC_SOURCE;
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, renderAecConfig({ sourceName: source }), "utf8");
  let restarted = false;
  if (options.restart) {
    await execFileAsync("systemctl", ["--user", "restart", "pipewire", "pipewire-pulse"]);
    restarted = true;
  }
  return { path: filePath, source, restarted };
}

export async function uninstallAecConfig(
  options: { readonly path?: string | undefined; readonly restart?: boolean | undefined } = {},
): Promise<{ readonly path: string; readonly removed: boolean; readonly restarted: boolean }> {
  const filePath = options.path ?? pipewireAecConfigPath();
  let removed = false;
  try {
    await unlink(filePath);
    removed = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let restarted = false;
  if (options.restart) {
    await execFileAsync("systemctl", ["--user", "restart", "pipewire", "pipewire-pulse"]);
    restarted = true;
  }
  return { path: filePath, removed, restarted };
}
