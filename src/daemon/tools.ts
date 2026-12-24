/** One-off commands that need the heavy parts but not a running daemon. */
import { access } from "node:fs/promises";
import { hasPipeWireAecPlugins, PwDumpNodeProbe } from "../audio/aec.ts";
import { decodeAudioFile, segmentRecording } from "../audio/offline.ts";
import type { SegmenterOptions } from "../audio/segmenter.ts";
import { SileroVad } from "../audio/silero.ts";
import { loadConfig, modelUrl } from "../config/load.ts";
import { paths } from "../config/paths.ts";
import type { Config } from "../config/schema.ts";
import { errorMessage } from "../core/types.ts";
import { createDesktop, DESKTOP_BACKENDS, detectBackend } from "../desktop/backends.ts";
import { describeWindows } from "../intent/describe.ts";
import { toUtterance } from "../intent/normalize.ts";
import { lazySnapshot } from "../intent/router.ts";
import type { Intent } from "../intent/types.ts";
import { ensureSileroModel } from "../models/silero-model.ts";
import { WhisperServerTranscriber } from "../stt/whisper-server.ts";
import { commandExists } from "../util/process.ts";
import { createCommandParts } from "./compose.ts";

export function segmenterOptions(config: Config): SegmenterOptions {
  return {
    threshold: config.vad.threshold,
    minSpeechMs: config.vad.min_speech_ms,
    minSilenceMs: config.vad.min_silence_ms,
    preRollMs: config.vad.pre_roll_ms,
    postRollMs: config.vad.post_roll_ms,
    maxUtteranceMs: config.vad.max_utterance_ms,
    minRms: config.vad.min_rms,
    minPeakRms: config.vad.min_peak_rms,
  };
}

export async function planText(text: string): Promise<Intent> {
  const config = await loadConfig();
  const desktop = createDesktop();
  const { apps, router, browser, sessions, editors } = await createCommandParts(config, desktop);
  const signal = AbortSignal.timeout(config.planner.timeout_ms + 5_000);
  return router.resolve(toUtterance(text, config.dictation.command_word), {
    snapshot: lazySnapshot(desktop.wm, signal),
    apps,
    browser,
    sessions,
    editors,
    signal,
  });
}

/** What the planner sees: the system, every workspace and window, and their integrations' details. */
export async function viewText(): Promise<string> {
  const config = await loadConfig();
  const desktop = createDesktop();
  const { view, system } = await createCommandParts(config, desktop);
  const signal = AbortSignal.timeout(10_000);
  const snapshot = await lazySnapshot(desktop.wm, signal)();
  return `${system}\n${await view.describe(snapshot, signal)}`;
}

/** The open windows on every workspace, as text. */
export async function windowsText(): Promise<string> {
  const desktop = createDesktop();
  const snapshot = await lazySnapshot(desktop.wm, AbortSignal.timeout(5_000))();
  return describeWindows(snapshot);
}

export async function* transcribeFile(file: string): AsyncGenerator<string> {
  const config = await loadConfig();
  const vad = await SileroVad.load(config.vad.model);
  const utterances = await segmentRecording(
    await decodeAudioFile(file),
    vad,
    segmenterOptions(config),
  );
  const whisper = new WhisperServerTranscriber({
    url: config.whisper.url,
    language: config.whisper.language,
    prompt: config.whisper.prompt,
    beamSize: config.whisper.beam_size,
    suppressNonSpeech: config.whisper.suppress_non_speech,
    noSpeechThreshold: config.whisper.no_speech_threshold,
    timeoutMs: config.whisper.timeout_ms,
  });
  yield `${utterances.length} utterance(s)`;
  for (const audio of utterances) {
    const started = performance.now();
    const text = await whisper.transcribe(audio);
    const ms = Math.round(performance.now() - started);
    yield `[${(audio.length / 16_000).toFixed(1)} s, ${ms} ms] ${text}  ->  "${toUtterance(text).text}"`;
  }
}

export async function fetchModels(): Promise<string> {
  const config = await loadConfig();
  const result = await ensureSileroModel(config.vad.model);
  return `Silero VAD ${result === "present" ? "already present" : "downloaded"}: ${config.vad.model}`;
}

async function reachable(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(3_000), redirect: "error" });
    return true;
  } catch {
    return false;
  }
}

async function ollamaModels(url: string): Promise<string[]> {
  const response = await fetch(new URL("/api/tags", url), { signal: AbortSignal.timeout(3_000) });
  const body = (await response.json()) as { models?: { name: string }[] };
  return (body.models ?? []).map((m) => m.name);
}

/** Prints a checklist; resolves false if anything required is missing. */
export async function doctor(): Promise<boolean> {
  let healthy = true;
  const check = (ok: boolean, label: string, hint = "") => {
    console.log(`${ok ? "✓" : "✗"} ${label}${!ok && hint ? `  (${hint})` : ""}`);
    if (!ok) healthy = false;
  };

  let config: Config;
  try {
    config = await loadConfig();
    check(true, `settings: ${paths.configFile()}`);
  } catch (error) {
    check(false, "settings", errorMessage(error));
    return false;
  }

  try {
    const backend = detectBackend();
    check(true, `session: ${backend.id}`);
    for (const tool of backend.tools)
      check(await commandExists(tool), `tool: ${tool}`, `install ${tool}`);
    for (const c of (await backend.checks?.(process.env)) ?? []) check(c.ok, c.label, c.hint);
  } catch (error) {
    check(
      false,
      "session",
      `${errorMessage(error)}; known: ${DESKTOP_BACKENDS.map((b) => b.id).join(", ")}`,
    );
  }
  for (const tool of ["pw-record", "gio", ...(config.ui.notify ? ["notify-send"] : [])]) {
    check(await commandExists(tool), `tool: ${tool}`);
  }
  if (config.audio.echo_cancel.enabled && !config.audio.target) {
    const aecPlugins = await hasPipeWireAecPlugins();
    const aecSource = config.audio.echo_cancel.source;
    const persistent = aecPlugins && (await new PwDumpNodeProbe().hasSource(aecSource));
    check(
      aecPlugins,
      `echo cancellation: PipeWire WebRTC AEC3 (${persistent ? `persistent: ${aecSource}` : "on-demand"})`,
      "install pipewire-audio / webrtc-audio-processing",
    );
  }

  check(
    await access(config.vad.model).then(
      () => true,
      () => false,
    ),
    `voice detection model: ${config.vad.model}`,
    "run: voxwm fetch-models",
  );
  check(
    await reachable(config.whisper.url),
    `whisper-server: ${config.whisper.url}`,
    "is it running?",
  );

  const sections = [
    ["planner", config.planner],
    ["vision", config.vision],
  ] as const;
  for (const [name, settings] of sections) {
    if (!settings.enabled) continue;
    const url = modelUrl(settings, config);
    try {
      const models = await ollamaModels(url);
      const wanted = settings.model.includes(":") ? settings.model : `${settings.model}:latest`;
      check(
        models.includes(wanted),
        `${name} model: ${settings.model} at ${url}`,
        `ollama pull ${settings.model}`,
      );
    } catch {
      check(false, `${name}: Ollama at ${url}`, "is it running?");
    }
  }
  if (
    config.planner.enabled &&
    config.vision.enabled &&
    config.planner.model === config.vision.model &&
    config.planner.num_ctx !== config.vision.num_ctx
  ) {
    check(
      false,
      `planner and vision share ${config.planner.model} with different num_ctx (${config.planner.num_ctx ?? "default"} vs ${config.vision.num_ctx ?? "default"})`,
      "set matching num_ctx on planner and vision in config.yaml to avoid Ollama model reloads",
    );
  }
  return healthy;
}
