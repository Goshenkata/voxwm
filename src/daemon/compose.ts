/**
 * The composition root: builds every part from the settings. The only file that picks concrete
 * classes; everything else depends on interfaces.
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import pino, { type DestinationStream, type Logger } from "pino";
import { Executor } from "../actions/executor.ts";
import { actionHandlers } from "../actions/handlers.ts";
import { parseCombo } from "../actions/keys.ts";
import { type AppCatalog, DesktopAppCatalog } from "../apps/catalog.ts";
import { systemApps, xdgDefaultBrowser } from "../apps/roles.ts";
import { describeSystem, gatherSystemFacts } from "../apps/system.ts";
import { PipeWireAecRunner, PwDumpNodeProbe } from "../audio/aec.ts";
import { NO_CLIP_RECORDER, RingClipRecorder } from "../audio/clips.ts";
import { PipeWireSource } from "../audio/pipewire.ts";
import { SileroVad } from "../audio/silero.ts";
import { createBrowserServices, dryRunBrowser } from "../browser/services.ts";
import type { BrowserServices } from "../browser/types.ts";
import { modelUrl } from "../config/load.ts";
import { paths } from "../config/paths.ts";
import type { Config } from "../config/schema.ts";
import { createDesktop } from "../desktop/backends.ts";
import { dryRunDesktop } from "../desktop/dry-run.ts";
import type { Desktop } from "../desktop/types.ts";
import { BrowserIntegration } from "../integrations/browser.ts";
import { type VoiceTargetRule, VoiceTargets } from "../integrations/dictation.ts";
import { type CommandHistory, ShellCommandHistory } from "../integrations/history.ts";
import {
  dryRunKittyRemote,
  KittenRemote,
  KittyHelper,
  KittyIntegration,
  type KittyRemote,
  type KittyTerminalHelper,
} from "../integrations/kitty.ts";
import { DesktopView } from "../integrations/view.ts";
import {
  type EditorServices,
  NO_EDITORS,
  SocketVsCodeBridge,
  VsCodeEditors,
  VsCodeIntegration,
} from "../integrations/vscode.ts";
import { FragmentResolver } from "../intent/fragments.ts";
import { OllamaPlanner } from "../intent/planner.ts";
import { IntentRouter } from "../intent/router.ts";
import { BUILTIN_RULES, macroRules, RuleResolver } from "../intent/rules.ts";
import type { Resolver } from "../intent/types.ts";
import { OllamaClient } from "../llm/ollama.ts";
import {
  AgyCliProvider,
  ProcAgyPresenceInspector,
  SqliteAgySummarySource,
} from "../sessions/agy.ts";
import {
  AntigravityDesktopProvider,
  SqliteAntigravityConversationSource,
} from "../sessions/antigravity.ts";
import { ClaudeCodeProvider, FileClaudeSessionSource } from "../sessions/claude.ts";
import {
  ClaudeDesktopProvider,
  ExecClaudeDesktopOpener,
  FileClaudeDesktopStore,
} from "../sessions/claude-desktop.ts";
import {
  FileGeminiSessionStore,
  GeminiCliProvider,
  LinuxProcessStartInspector,
} from "../sessions/gemini.ts";
import { SessionsIntegration } from "../sessions/integration.ts";
import {
  ChainSessionMatcher,
  EmbeddingSessionMatcher,
  FuzzySessionMatcher,
  NO_SESSIONS,
  SessionRegistry,
} from "../sessions/registry.ts";
import type { SessionMatcher, SessionProvider, SessionServices } from "../sessions/types.ts";
import { DesktopSttContextProvider, NO_STT_CONTEXT } from "../stt/context.ts";
import { ReplacingTranscriber } from "../stt/replacements.ts";
import type { Transcriber } from "../stt/types.ts";
import { WhisperServerTranscriber } from "../stt/whisper-server.ts";
import { NotifySendNotifier, SilentNotifier } from "../ui/notifier.ts";
import { createJournalSink, type JournalSink } from "../util/journal.ts";
import {
  DesktopScreenSnapshotter,
  DisabledLocator,
  type ElementLocator,
  OllamaVisionLocator,
  type ScreenSnapshotter,
} from "../vision/locator.ts";
import { VoxDaemon } from "./daemon.ts";
import { RecentCommandMemory } from "./memory.ts";
import { type ManagedModel, ModelKeeper } from "./models.ts";

export interface ComposeOptions {
  readonly dryRun?: boolean;
  /** Log to stderr instead of the log file. */
  readonly foreground?: boolean;
}

export interface LoggerHandle {
  readonly log: Logger;
  close(): Promise<void>;
}

export interface LoggerDeps {
  readonly createJournal?: (identifier: string) => JournalSink;
  readonly stateDir?: () => string;
  readonly stderr?: DestinationStream;
}

function closeFileDest(dest: ReturnType<typeof pino.destination>): Promise<void> {
  return new Promise<void>((resolve) => {
    try {
      dest.flushSync();
    } catch {
      // Ignore flush errors during shutdown.
    }
    const timer = setTimeout(resolve, 250);
    dest.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    dest.end();
  });
}

export async function createLogger(
  config: Config,
  foreground: boolean,
  deps: LoggerDeps = {},
): Promise<LoggerHandle> {
  if (foreground) {
    return {
      log: pino({ level: config.log.level }, deps.stderr ?? pino.destination(2)),
      close: async () => {},
    };
  }
  const openFile = async (file: string) => {
    await mkdir(join(file, ".."), { recursive: true });
    return pino.destination({ dest: file, mkdir: true, sync: false });
  };
  if (config.log.journal) {
    const journal = (deps.createJournal ?? ((identifier) => createJournalSink({ identifier })))(
      config.log.journal_identifier,
    );
    if (!config.log.file) {
      return {
        log: pino({ level: config.log.level }, journal.stream),
        close: () => journal.close(),
      };
    }
    const fileDest = await openFile(config.log.file);
    const stream = pino.multistream([
      { level: config.log.level, stream: fileDest },
      { level: config.log.level, stream: journal.stream },
    ]);
    return {
      log: pino({ level: config.log.level }, stream),
      close: async () => {
        await Promise.all([closeFileDest(fileDest), journal.close()]);
      },
    };
  }
  const file = config.log.file ?? join((deps.stateDir ?? (() => paths.stateDir()))(), "daemon.log");
  const fileDest = await openFile(file);
  return {
    log: pino({ level: config.log.level }, fileDest),
    close: () => closeFileDest(fileDest),
  };
}

function createSessionServices(
  config: Config,
  kitty: KittyTerminalHelper | undefined,
): SessionServices {
  const settings = config.integrations.sessions;
  if (!settings.enabled) return NO_SESSIONS;
  const providers: SessionProvider[] = [];
  const claudeSources = new Map<string, FileClaudeSessionSource>();
  const claudeSource = (dir: string) => {
    let source = claudeSources.get(dir);
    if (!source) {
      source = new FileClaudeSessionSource(dir, undefined, { cacheTtlMs: 300 });
      claudeSources.set(dir, source);
    }
    return source;
  };
  if (settings.claude_code.enabled) {
    providers.push(new ClaudeCodeProvider(claudeSource(settings.claude_code.dir), kitty));
  }
  if (settings.claude_desktop.enabled) {
    const cd = settings.claude_desktop;
    providers.push(
      new ClaudeDesktopProvider(
        new FileClaudeDesktopStore(cd.config_dir, { cacheTtlMs: 300 }),
        claudeSource(cd.dir),
        new ExecClaudeDesktopOpener(cd.command),
        { limit: cd.limit },
      ),
    );
  }
  if (settings.gemini_cli.enabled) {
    providers.push(
      new GeminiCliProvider(
        kitty,
        new FileGeminiSessionStore(settings.gemini_cli.dir),
        new LinuxProcessStartInspector(),
      ),
    );
  }
  if (settings.agy.enabled) {
    providers.push(
      new AgyCliProvider(
        kitty,
        new ProcAgyPresenceInspector(settings.agy.dir),
        new SqliteAgySummarySource(settings.agy.dir),
      ),
    );
  }
  if (settings.antigravity_desktop.enabled) {
    const agyDesktop = settings.antigravity_desktop;
    const pickerKey = parseCombo(agyDesktop.picker_key);
    if (!pickerKey)
      throw new Error(`antigravity_desktop.picker_key: "${agyDesktop.picker_key}" is not a key`);
    providers.push(
      new AntigravityDesktopProvider(
        new SqliteAntigravityConversationSource(agyDesktop.dir, {
          projectsDir: agyDesktop.projects_dir,
          cacheTtlMs: 300,
        }),
        {
          apps: agyDesktop.apps,
          limit: agyDesktop.limit,
          pickerKey,
          focusDelayMs: agyDesktop.focus_delay_ms,
          pickerDelayMs: agyDesktop.picker_delay_ms,
          pickerSubmitDelayMs: agyDesktop.picker_submit_delay_ms,
          verifyTimeoutMs: agyDesktop.verify_timeout_ms,
        },
      ),
    );
  }
  if (providers.length === 0) return NO_SESSIONS;
  const fuzzy = new FuzzySessionMatcher(settings.fuzzy_threshold);
  const matchers: SessionMatcher[] = [fuzzy];
  const embedding = settings.embedding ?? config.browser.embedding;
  if (embedding) {
    const client = new OllamaClient(modelUrl(embedding, config), config.ollama.keep_alive);
    matchers.push(
      new EmbeddingSessionMatcher(client, {
        model: embedding.model,
        minSimilarity: embedding.min_similarity,
        minMargin: embedding.min_margin,
        timeoutMs: embedding.timeout_ms,
      }),
    );
  }
  return new SessionRegistry(providers, new ChainSessionMatcher(matchers));
}

/** The parts that turn text into actions, shared by the daemon and `voxwm plan`. */
export async function createCommandParts(
  config: Config,
  desktop: Desktop,
  browser: BrowserServices = createBrowserServices(config),
  options: { readonly kittyRemote?: KittyRemote; readonly log?: Logger } = {},
) {
  // The desktop's own terminal and browser, unless the settings name others.
  const roles = await systemApps({
    wmVariables: (signal) => desktop.wm.variables(signal),
    defaultBrowser: xdgDefaultBrowser,
  });
  const appTargets = { ...roles, ...config.apps };
  const apps: AppCatalog = await DesktopAppCatalog.load(appTargets);
  const { browser: tabsView, kitty, sessions: sessionSettings } = config.integrations;
  const kittyRemote = kitty.enabled
    ? (options.kittyRemote ?? new KittenRemote(kitty.sockets))
    : undefined;
  const commandHistory: CommandHistory = new ShellCommandHistory();
  const cliTools = config.dictation.targets.flatMap((t) =>
    t.terminal_programs?.[0] ? [{ name: t.name, command: t.terminal_programs[0] }] : [],
  );
  const kittyHelper = kittyRemote ? new KittyHelper(kittyRemote) : undefined;
  const terminals = kittyRemote
    ? [
        new KittyIntegration(
          kittyRemote,
          {
            outputLines: kitty.output_lines,
            otherOutputLines: kitty.other_output_lines,
            historyCommands: kitty.history_commands,
          },
          kittyHelper,
          commandHistory,
        ),
      ]
    : [];
  const sessions = createSessionServices(config, kittyHelper);
  const vs = config.integrations.vscode;
  const vscodeBridge = vs.enabled ? new SocketVsCodeBridge(vs.sockets) : undefined;
  const editors: EditorServices = vscodeBridge
    ? new VsCodeEditors(vscodeBridge, { apps: vs.apps, fuzzyThreshold: vs.fuzzy_threshold })
    : NO_EDITORS;
  const vscode = vscodeBridge
    ? new VsCodeIntegration(vscodeBridge, {
        apps: vs.apps,
        view: { editors: vs.editors_in_view, titleLength: 60 },
        claudeVoice: {
          mode: vs.claude_voice.mode,
          focusCommand: vs.claude_voice.focus_command,
          viewTypes: vs.claude_voice.view_types,
          toggle: parseCombo(vs.claude_voice.toggle),
          after: vs.claude_voice.after.flatMap((k) => parseCombo(k) ?? []),
          cancel: vs.claude_voice.cancel.flatMap((k) => parseCombo(k) ?? []),
          focusDelayMs: vs.claude_voice.focus_delay_ms,
        },
      })
    : undefined;
  const voice = new VoiceTargets(
    config.dictation.targets.map((t) => voiceTargetRule(t)),
    terminals,
    vscode ? [vscode] : [],
  );
  const view = new DesktopView([
    new BrowserIntegration(browser, {
      tabsPerWindow: tabsView.tabs_per_window,
      pageItems: tabsView.page_items,
    }),
    ...terminals,
    ...(vscode ? [vscode] : []),
    ...(sessionSettings.enabled
      ? [new SessionsIntegration(sessions, { perProvider: sessionSettings.per_provider })]
      : []),
  ]);
  const system = describeSystem(
    await gatherSystemFacts({ windowManager: desktop.wm.name, apps: appTargets, cliTools }),
  );
  const plannerOllama = new OllamaClient(
    modelUrl(config.planner, config),
    config.ollama.keep_alive,
  );
  const screenSnapshotter: ScreenSnapshotter | undefined =
    config.vision.enabled && config.planner.vision !== "off"
      ? new DesktopScreenSnapshotter(desktop)
      : undefined;
  const captureScreen = screenSnapshotter
    ? (signal: AbortSignal) => screenSnapshotter.capture(signal)
    : undefined;
  const resolvers: Resolver[] = [
    new RuleResolver([...macroRules(config.macros), ...BUILTIN_RULES], {
      sites: config.browser.sites,
      cliTools,
      commandHistory,
    }),
  ];
  if (config.planner.enabled) {
    resolvers.push(
      new FragmentResolver(),
      new OllamaPlanner(plannerOllama, {
        model: config.planner.model,
        think: config.planner.think,
        contextLength: config.planner.num_ctx,
        timeoutMs: config.planner.timeout_ms,
        windowManager: desktop.wm.name,
        system,
        view,
        ...(config.planner.vision === "always" && captureScreen ? { captureScreen } : {}),
        ...(options.log
          ? {
              onResolve: ({ vision, request }) =>
                options.log?.info({ vision, request }, "planning"),
            }
          : {}),
      }),
    );
  }
  const locator: ElementLocator = config.vision.enabled
    ? new OllamaVisionLocator(
        desktop,
        new OllamaClient(modelUrl(config.vision, config), config.ollama.keep_alive),
        {
          model: config.vision.model,
          think: config.vision.think,
          contextLength: config.vision.num_ctx,
          timeoutMs: config.vision.timeout_ms,
          ...(options.log
            ? {
                onLocate: (event) => options.log?.info(event, "vision locate"),
              }
            : {}),
        },
      )
    : new DisabledLocator();
  return {
    apps,
    router: new IntentRouter(resolvers),
    locator,
    screenSnapshotter,
    browser,
    sessions,
    editors,
    vscodeBridge,
    commandHistory,
    view,
    system,
    voice,
  };
}

/** A dictation target from the settings, with its key names parsed. */
function voiceTargetRule(t: Config["dictation"]["targets"][number]): VoiceTargetRule {
  const combo = (text: string) => {
    const parsed = parseCombo(text);
    if (!parsed) throw new Error(`dictation target "${t.name}": "${text}" is not a key`);
    return parsed;
  };
  return {
    name: t.name,
    ...(t.apps ? { apps: t.apps } : {}),
    ...(t.terminal_programs ? { terminalPrograms: t.terminal_programs } : {}),
    ...(t.hold
      ? { trigger: { hold: combo(t.hold) } }
      : t.toggle
        ? { trigger: { toggle: [combo(t.toggle)] } }
        : {}),
    after: t.after.map(combo),
    ...(t.after_delay_ms !== undefined ? { afterDelayMs: t.after_delay_ms } : {}),
    cancel: t.cancel.map(combo),
    ...(t.cancel_after_stop !== undefined ? { cancelAfterStop: t.cancel_after_stop } : {}),
    ...(t.cancel_delay_ms !== undefined ? { cancelDelayMs: t.cancel_delay_ms } : {}),
  };
}

/** Loading a model can take a while when the disk is busy; it runs in the background. */
const MODEL_LOAD_TIMEOUT_MS = 120_000;
const MODEL_UNLOAD_TIMEOUT_MS = 15_000;

/**
 * Every model voxwm uses. Speech comes first: it needs the GPU, while Ollama can put what doesn't
 * fit on the CPU.
 */
export function managedModels(config: Config, transcriber: Transcriber): ManagedModel[] {
  const { preload } = config.models;
  const { planner, vision, browser, integrations } = config;
  const models: ManagedModel[] = [
    {
      name: "speech",
      ...(preload ? { load: async () => transcriber.warmup?.() } : {}),
      unload: async () => transcriber.unload?.(),
    },
  ];
  const seen = new Set<string>();
  const add = (
    endpoint: { model: string; url?: string | undefined; num_ctx?: number | undefined },
    load: boolean,
  ) => {
    const url = modelUrl(endpoint, config);
    const key = `${url} ${endpoint.model}`;
    if (seen.has(key)) return;
    seen.add(key);
    const client = new OllamaClient(url, config.ollama.keep_alive);
    models.push({
      name: endpoint.model,
      ...(load
        ? {
            load: () =>
              client.load(endpoint.model, {
                contextLength: endpoint.num_ctx,
                timeoutMs: MODEL_LOAD_TIMEOUT_MS,
              }),
          }
        : {}),
      unload: () => client.unload(endpoint.model, { timeoutMs: MODEL_UNLOAD_TIMEOUT_MS }),
    });
  };
  if (planner.enabled) add(planner, preload);
  if (vision.enabled) add(vision, false);
  if (browser.enabled && browser.embedding) add(browser.embedding, false);
  if (integrations.sessions.enabled && integrations.sessions.embedding)
    add(integrations.sessions.embedding, false);
  return models;
}

export async function createDaemon(config: Config, options: ComposeOptions = {}) {
  const { log, close: closeLog } = await createLogger(config, options.foreground ?? false);
  const realDesktop = createDesktop();
  const desktop = options.dryRun
    ? dryRunDesktop(realDesktop, (line) => log.info(`[dry run] ${line}`))
    : realDesktop;
  const realBrowser = createBrowserServices(config);
  const browser = options.dryRun
    ? dryRunBrowser(realBrowser, (line) => log.info(`[dry run] ${line}`))
    : realBrowser;
  const realKitty = config.integrations.kitty.enabled
    ? new KittenRemote(config.integrations.kitty.sockets)
    : undefined;
  const kittyRemote =
    realKitty && options.dryRun
      ? dryRunKittyRemote(realKitty, (line) => log.info(`[dry run] ${line}`))
      : realKitty;
  const {
    apps,
    router,
    locator,
    screenSnapshotter,
    sessions,
    editors,
    vscodeBridge,
    commandHistory,
    voice,
    view,
  } = await createCommandParts(config, desktop, browser, {
    ...(kittyRemote ? { kittyRemote } : {}),
    log,
  });
  const baseTranscriber: Transcriber = new WhisperServerTranscriber({
    url: config.whisper.url,
    language: config.whisper.language,
    prompt: config.whisper.prompt,
    beamSize: config.whisper.beam_size,
    suppressNonSpeech: config.whisper.suppress_non_speech,
    noSpeechThreshold: config.whisper.no_speech_threshold,
    timeoutMs: config.whisper.timeout_ms,
  });
  const transcriber: Transcriber =
    Object.keys(config.whisper.replacements).length > 0
      ? new ReplacingTranscriber(baseTranscriber, config.whisper.replacements)
      : baseTranscriber;
  const sttContext = config.whisper.auto_context.enabled
    ? new DesktopSttContextProvider({
        basePrompt: config.whisper.prompt,
        apps,
        wm: desktop.wm,
        sessions,
        vscode: vscodeBridge,
        voiceTargetNames: config.dictation.targets.map((t) => t.name),
        commandHistory,
        terminalApps: config.safety.terminals,
        maxChars: config.whisper.auto_context.max_chars,
        maxApps: config.whisper.auto_context.max_apps,
        maxSessions: config.whisper.auto_context.max_sessions,
        maxCommands: config.whisper.auto_context.max_commands,
      })
    : NO_STT_CONTEXT;
  const daemon = new VoxDaemon({
    config,
    desktop,
    apps,
    browser,
    sessions,
    editors,
    view,
    ...(screenSnapshotter
      ? { captureScreen: (signal: AbortSignal) => screenSnapshotter.capture(signal) }
      : {}),
    memory: new RecentCommandMemory({
      maxTurns: config.agent.memory_turns,
      ttlMs: config.agent.memory_ttl_ms,
    }),
    router,
    voice,
    log,
    audio: new PipeWireSource({
      target: config.audio.target,
      ...(config.audio.echo_cancel.enabled && !config.audio.target
        ? (() => {
            const probe = new PwDumpNodeProbe();
            return {
              echoCancel: {
                source: config.audio.echo_cancel.source,
                probe,
                runner: new PipeWireAecRunner(probe),
                onFallback: (source, reason) =>
                  log.warn(
                    { source, ...(reason ? { reason } : {}) },
                    "PipeWire echo cancellation unavailable; using default mic",
                  ),
              },
            };
          })()
        : {}),
    }),
    vad: await SileroVad.load(config.vad.model),
    clips: config.audio.save_clips.enabled
      ? new RingClipRecorder({
          dir: config.audio.save_clips.dir ?? paths.clipsDir(),
          maxClips: config.audio.save_clips.max_clips,
        })
      : NO_CLIP_RECORDER,
    transcriber,
    models: new ModelKeeper(managedModels(config, transcriber), {
      unloadAfterMs: config.models.unload_after_off_ms,
      log,
    }),
    sttContext,
    notifier: config.ui.notify
      ? new NotifySendNotifier(config.ui.notify_timeout_ms)
      : new SilentNotifier(),
    createExecutor: (confirm) =>
      new Executor({
        desktop,
        apps,
        locator,
        browser,
        sessions,
        editors,
        handlers: actionHandlers,
        policy: config.safety,
        confirm,
        // Asked-for information ("what's open") is shown even with ui.notify off.
        notify: (title, body) =>
          new NotifySendNotifier(config.ui.notify_timeout_ms).notify(title, body, "low"),
      }),
  });
  return { daemon, log, desktop, closeLog };
}
