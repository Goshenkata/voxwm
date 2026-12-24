/**
 * The daemon: owns the microphone, turns speech into commands and runs them, and reports what it
 * is doing. While a command runs it keeps listening, so "stop" and "yes"/"no" still get through.
 */
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Logger } from "pino";
import type { Executor } from "../actions/executor.ts";
import type { Plan } from "../actions/schema.ts";
import type { AppCatalog } from "../apps/catalog.ts";
import { type ClipMetadata, type ClipRecorder, NO_CLIP_RECORDER } from "../audio/clips.ts";
import { type SegmenterEvent, UtteranceSegmenter } from "../audio/segmenter.ts";
import type { AudioSource, AudioStream, VoiceDetector } from "../audio/types.ts";
import type { BrowserServices } from "../browser/types.ts";
import type { Config } from "../config/schema.ts";
import { errorMessage, isAbortLike } from "../core/types.ts";
import type { Desktop } from "../desktop/types.ts";
import type { VoiceTargets } from "../integrations/dictation.ts";
import type { DesktopView } from "../integrations/view.ts";
import type { EditorServices } from "../integrations/vscode.ts";
import { isChatter, joinCutOff } from "../intent/fragments.ts";
import { isNoise, toUtterance } from "../intent/normalize.ts";
import { type IntentRouter, lazySnapshot } from "../intent/router.ts";
import { matchControl } from "../intent/rules.ts";
import type { ControlCommand, Utterance } from "../intent/types.ts";
import type { Request } from "../ipc/protocol.ts";
import type { ControlTarget } from "../ipc/server.ts";
import type { SessionServices } from "../sessions/types.ts";
import type { Phase, Status } from "../status/status.ts";
import { NO_STT_CONTEXT, type SttContextProvider } from "../stt/context.ts";
import type { Transcriber } from "../stt/types.ts";
import type { Notifier } from "../ui/notifier.ts";
import { Handoff } from "./handoff.ts";
import { type CommandMemory, RecentCommandMemory } from "./memory.ts";
import { type ModelLifecycle, UNMANAGED_MODELS } from "./models.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

import { type LoopResult, type ResumeState, type RoundRecord, runRounds } from "./rounds.ts";

function newRequestId(): string {
  return randomBytes(3).toString("hex");
}

function lastCheck(rounds: readonly RoundRecord[]): string | undefined {
  for (let i = rounds.length - 1; i >= 0; i--) {
    const check = rounds[i]?.check;
    if (check) return check;
  }
  return undefined;
}

export interface DaemonDeps {
  readonly config: Config;
  readonly desktop: Desktop;
  readonly audio: AudioSource;
  readonly vad: VoiceDetector;
  readonly transcriber: Transcriber;
  readonly sttContext?: SttContextProvider;
  readonly clips?: ClipRecorder;
  readonly router: IntentRouter;
  /** Chat windows with their own voice input, which voxwm starts and stops instead of acting. */
  readonly voice: Pick<VoiceTargets, "voiceTarget">;
  readonly apps: AppCatalog;
  readonly browser: BrowserServices;
  readonly sessions: SessionServices;
  readonly editors?: EditorServices;
  /** What the planner sees; looked at again before each later round of a multi-step request. */
  readonly view?: Pick<DesktopView, "describe">;
  /** Captures a screenshot of the focused monitor for `look` steps or failure retries. */
  readonly captureScreen?: (signal: AbortSignal) => Promise<string | undefined>;
  /** Short-term cross-command memory for vague follow-ups. */
  readonly memory?: CommandMemory;
  /** Loads the GPU models when turned on and frees them when off. */
  readonly models?: ModelLifecycle;
  readonly notifier: Notifier;
  readonly log: Logger;
  /** Builds the executor; the daemon supplies how confirmations are asked. */
  createExecutor(confirm: (question: string, signal: AbortSignal) => Promise<boolean>): Executor;
}

/** Quitting waits at most this long for the models to be freed. */
const SHUTDOWN_UNLOAD_MS = 3_000;

interface PendingConfirmation {
  answer(yes: boolean): void;
}

/** A request that stopped before it was done, kept for a while for "keep going". */
interface UnfinishedRequest {
  readonly utterance: Utterance;
  readonly resume: ResumeState;
  readonly until: number;
}

/** A command spoken while another command is running, waiting to run next. */
interface QueuedCommand {
  readonly utterance: Utterance;
  readonly log: Logger;
  readonly enqueuedAt: number;
  readonly resolve: (result: string) => void;
}

export class VoxDaemon implements ControlTarget {
  readonly #deps: DaemonDeps;
  readonly #events = new EventEmitter();
  readonly #segmenter: UtteranceSegmenter;
  /** Started when speech begins in a chat window with its own voice input. */
  #handoff: Promise<Handoff | undefined> | undefined;
  /** The latest hand-off, kept after it's taken: the next one waits for it to end. */
  #lastHandoff: Promise<Handoff | undefined> = Promise.resolve(undefined);
  /** The app's voice input is on for the current speech (the status says so). */
  #handingOff = false;
  readonly #executor: Executor;
  readonly #memory: CommandMemory;
  readonly #models: ModelLifecycle;
  #status: Status = { phase: "off", updatedAt: Date.now() };
  #stream: AudioStream | undefined;
  #listening: Promise<void> | undefined;
  #job: AbortController | undefined;
  readonly #queue: QueuedCommand[] = [];
  #confirmation: PendingConfirmation | undefined;
  /** Transcriptions run one at a time, in the order speech ended. */
  #transcriptions: Promise<void> = Promise.resolve();
  #messageTimer: NodeJS.Timeout | undefined;
  #onQuit: (() => void) | undefined;
  #unfinished: UnfinishedRequest | undefined;
  /** The start of a command cut off by a pause ("go to"), waiting for the rest. */
  #cutOff: { readonly utterance: Utterance; readonly until: number } | undefined;
  #jobStarted = 0;

  constructor(deps: DaemonDeps) {
    this.#deps = deps;
    const { vad } = deps.config;
    this.#segmenter = new UtteranceSegmenter({
      minPeakRms: vad.min_peak_rms,
      threshold: vad.threshold,
      minSpeechMs: vad.min_speech_ms,
      minSilenceMs: vad.min_silence_ms,
      preRollMs: vad.pre_roll_ms,
      postRollMs: vad.post_roll_ms,
      maxUtteranceMs: vad.max_utterance_ms,
      minRms: vad.min_rms,
    });
    this.#executor = deps.createExecutor((question, signal) => this.#confirm(question, signal));
    this.#models = deps.models ?? UNMANAGED_MODELS;
    this.#memory =
      deps.memory ??
      new RecentCommandMemory({
        maxTurns: deps.config.agent.memory_turns,
        ttlMs: deps.config.agent.memory_ttl_ms,
      });
  }

  get isListening(): boolean {
    return this.#stream !== undefined;
  }

  status(): Status {
    return this.#status;
  }

  onStatus(listener: (status: Status) => void): () => void {
    this.#events.on("status", listener);
    return () => this.#events.off("status", listener);
  }

  /** Called when a client asks the daemon to quit. */
  onQuit(callback: () => void): void {
    this.#onQuit = callback;
  }

  async handle(request: Exclude<Request, { cmd: "subscribe" }>): Promise<string | undefined> {
    switch (request.cmd) {
      case "toggle":
        await (this.isListening ? this.stopListening() : this.startListening());
        return undefined;
      case "on":
        await this.startListening();
        return undefined;
      case "off":
        await this.stopListening();
        return undefined;
      case "stop":
        this.#control("stop");
        return undefined;
      case "confirm":
        this.#control(request.answer ? "yes" : "no");
        return undefined;
      case "run":
        return this.#handleUtterance(toUtterance(request.text, this.#commandWord));
      case "status":
        return undefined;
      case "quit":
        setImmediate(() => this.#onQuit?.());
        return "quitting";
    }
  }

  async startListening(): Promise<void> {
    if (this.#stream) return;
    this.#deps.vad.reset();
    this.#segmenter.reset();
    const stream = this.#deps.audio.open();
    this.#stream = stream;
    this.#listening = this.#listen(stream);
    this.#deps.log.info("listening");
    this.#models.acquire();
    this.#settle();
  }

  async stopListening(): Promise<void> {
    const stream = this.#stream;
    if (!stream) return;
    this.#stream = undefined;
    await stream.close();
    await this.#listening;
    // Never leave an app's push-to-talk key held down.
    await (await this.#takeHandoff())?.cancel().catch((error) => this.#handoffFailed(error));
    this.#segmenter.reset();
    this.#deps.log.info("microphone closed");
    this.#models.release();
    this.#settle();
  }

  async shutdown(): Promise<void> {
    this.#clearQueue("cancelled");
    this.#job?.abort();
    this.#confirmation?.answer(false);
    await this.stopListening();
    clearTimeout(this.#messageTimer);
    await Promise.race([this.#models.close(), sleep(SHUTDOWN_UNLOAD_MS)]);
  }

  async #listen(stream: AudioStream): Promise<void> {
    try {
      for await (const frame of stream.frames) {
        const probability = await this.#deps.vad.probability(frame);
        for (const event of this.#segmenter.push(frame, probability)) this.#onSegment(event);
      }
    } catch (error) {
      if (this.#stream !== stream) return; // closed on purpose
      this.#deps.log.error({ err: error }, "microphone failed");
      this.#stream = undefined;
      this.#models.release();
      this.#fail(`microphone: ${errorMessage(error)}`);
    }
  }

  #onSegment(event: SegmenterEvent): void {
    const idle = !this.#job && !this.#confirmation;
    // Hand off at the first sign of speech so the app records the first words too; a noise
    // ends up "discarded", which cancels it.
    if (event.type === "speech-onset" && idle) {
      this.#handoff = this.#startHandoff(this.#lastHandoff);
      this.#lastHandoff = this.#handoff.catch(() => undefined);
    }
    if (event.type === "speech-start" && idle && !this.#handingOff) this.#setStatus("hearing");
    if (event.type === "discarded") {
      const handoff = this.#takeHandoff();
      void handoff
        .then(async (h) => {
          if (!h) return;
          this.#deps.log.debug({ target: h.target.name }, "handoff abandoned");
          await h.abandon();
        })
        .catch((error) => this.#handoffFailed(error));
      if (idle) this.#settle();
    }
    if (event.type === "utterance") {
      this.#deps.log.debug({ ms: event.durationMs }, "utterance");
      const handoff = this.#takeHandoff();
      this.#transcriptions = this.#transcriptions
        .then(() => this.#transcribe(event.audio, event.durationMs, handoff))
        .catch((error) => this.#deps.log.error({ err: error }, "utterance failed"));
    }
  }

  /**
   * Speech started: if the focused window has its own voice input (Claude), start it, so the app
   * records and transcribes. Waits a little longer for pauses while it's on.
   */
  async #startHandoff(previous: Promise<Handoff | undefined>): Promise<Handoff | undefined> {
    // The last speech's hand-off ends after Whisper; pressing the key before that would swap the
    // presses (a toggle's second press would start recording instead of stopping it).
    const last = await previous;
    if (last) await Promise.race([last.done, sleep(15_000)]);
    const signal = AbortSignal.timeout(1_500);
    const focused = (await this.#deps.desktop.wm.windows(signal)).find((w) => w.focused);
    const target = focused && (await this.#deps.voice.voiceTarget(focused, signal));
    if (!target) return undefined;
    const handoff = new Handoff(target, this.#deps.desktop.keyboard);
    const { pause_ms, max_ms } = this.#deps.config.dictation;
    this.#segmenter.setEndpointing({ minSilenceMs: pause_ms, maxUtteranceMs: max_ms });
    await handoff.start();
    this.#deps.log.info(
      {
        target: target.name,
        app: focused.app,
        title: focused.title,
        workspace: focused.workspace,
      },
      target.trigger ? "handed off" : "staying quiet",
    );
    if (target.trigger) {
      this.#handingOff = true;
      this.#setStatus("acting", `${target.name} is listening`);
    }
    return handoff;
  }

  /** The current speech's hand-off (if any), detached so the next speech starts afresh. */
  #takeHandoff(): Promise<Handoff | undefined> {
    const handoff = (this.#handoff ?? Promise.resolve(undefined)).catch((error) => {
      this.#handoffFailed(error);
      return undefined;
    });
    this.#handoff = undefined;
    this.#handingOff = false;
    this.#segmenter.setEndpointing();
    return handoff;
  }

  #handoffFailed(error: unknown, log: Logger = this.#deps.log): void {
    log.error({ err: error }, "hand-off failed");
    this.#fail(`dictation: ${errorMessage(error)}`);
  }

  #requestLogger(req = newRequestId()): Logger {
    return this.#deps.log.child({ req });
  }

  #recordClip(audio: Float32Array, meta: ClipMetadata, log: Logger): void {
    const recorder = this.#deps.clips ?? NO_CLIP_RECORDER;
    void recorder.save(audio, meta).catch((error) => {
      log.warn({ error: errorMessage(error) }, "clip save failed");
    });
  }

  async #transcribe(
    audio: Float32Array,
    audioMs: number,
    handoff?: Promise<Handoff | undefined>,
  ): Promise<void> {
    if (!this.#job && !this.#confirmation) this.#setStatus("transcribing");
    const req = newRequestId();
    const log = this.#requestLogger(req);
    const timestamp = new Date().toISOString();
    let raw: string;
    const started = performance.now();
    try {
      const context = await (this.#deps.sttContext ?? NO_STT_CONTEXT)
        .build()
        .catch(() => undefined);
      raw = await this.#deps.transcriber.transcribe(audio, context ? { context } : undefined);
    } catch (error) {
      const errorText = errorMessage(error);
      log.warn({ error: errorText, audioMs }, "transcription failed");
      this.#recordClip(audio, { req, timestamp, audioMs, error: errorText }, log);
      // The app recorded it too: let it have it rather than leave it recording.
      await (await handoff)?.finish().catch((e) => this.#handoffFailed(e, log));
      this.#fail(`speech recognition: ${errorText}`);
      return;
    }
    const transcribeMs = Math.round(performance.now() - started);
    const utterance = toUtterance(raw, this.#commandWord);
    log.info(
      {
        raw,
        addressed: Boolean(utterance.addressed),
        audioMs,
        ms: transcribeMs,
      },
      "heard",
    );
    const app = await handoff;
    this.#recordClip(
      audio,
      {
        req,
        timestamp,
        audioMs,
        raw,
        addressed: Boolean(utterance.addressed),
        transcribeMs,
        ...(app ? { handedOff: app.target.name } : {}),
      },
      log,
    );
    if (app) {
      // The app heard it too. A command for voxwm ("computer, …", "stop listening") throws the
      // app's recording away; anything else is the app's to send.
      if (!utterance.addressed && !this.#isControl(utterance)) {
        await app.finish().catch((error) => this.#handoffFailed(error, log));
        log.info({ target: app.target.name }, "handoff finished");
        this.#settle(app.target.trigger ? `sent to ${app.target.name}` : undefined);
        return;
      }
      await app.cancel().catch((error) => this.#handoffFailed(error, log));
      log.info({ target: app.target.name }, "handoff cancelled");
    }
    if (isNoise(utterance)) {
      log.info({ raw }, "ignored noise");
      if (!this.#job && !this.#confirmation) this.#settle();
      return;
    }
    // Commands run in the background, so the next utterance ("stop") is heard meanwhile.
    void this.#handleUtterance(utterance, log);
  }

  /** Acts on one utterance and resolves with a short account of what happened. */
  get #commandWord(): readonly string[] {
    return this.#deps.config.dictation.command_word;
  }

  /** A command about voxwm itself; "yes"/"no" only while something is waiting for one. */
  #isControl(utterance: Utterance): boolean {
    const control = matchControl(utterance);
    return (
      control !== undefined &&
      (this.#confirmation !== undefined || (control !== "yes" && control !== "no"))
    );
  }

  async #handleUtterance(heard: Utterance, log: Logger = this.#requestLogger()): Promise<string> {
    const cutOff = this.#cutOff;
    this.#cutOff = undefined;
    const joined =
      cutOff && cutOff.until >= Date.now() && !this.#isControl(heard)
        ? joinCutOff(cutOff.utterance, heard)
        : undefined;
    if (joined) log.info({ raw: joined.raw }, "joined with cut-off start");
    const utterance = joined ?? heard;
    const control = matchControl(utterance);
    if (control && this.#isControl(utterance)) return this.#control(control);
    if (this.#confirmation) return "waiting for yes or no";
    if (this.#job) {
      const limit = this.#deps.config.agent.queue_size;
      if (limit <= 0 || isChatter(utterance.text)) {
        log.info({ raw: utterance.raw, queued: this.#queue.length }, "busy, ignored");
        if (limit <= 0) this.#flash(`busy, ignored "${utterance.text}"`);
        return "busy";
      }
      // Full: the latest command is what the user wants now, so the oldest makes room.
      while (this.#queue.length >= limit) {
        const oldest = this.#queue.shift();
        oldest?.log.info({ raw: oldest.utterance.raw }, "replaced by a newer command");
        oldest?.resolve("replaced");
      }
      return new Promise<string>((resolve) => {
        this.#queue.push({ utterance, log, enqueuedAt: Date.now(), resolve });
        log.info({ raw: utterance.raw, queued: this.#queue.length }, "queued");
        this.#flash(`queued "${utterance.text}"`);
        void this.#interruptFor(utterance, log);
      });
    }
    return this.#runCommand(utterance, log);
  }

  /**
   * A fixed command ("go back") spoken during a long request: the user has moved on, so the
   * request is cancelled once it has had `interrupt_after_ms`, and the queued command runs.
   */
  async #interruptFor(utterance: Utterance, log: Logger): Promise<void> {
    const job = this.#job;
    if (!job) return;
    const { desktop, router, apps, browser, sessions, editors, config } = this.#deps;
    const instant = await router
      .isInstant(utterance, {
        snapshot: lazySnapshot(desktop.wm, job.signal),
        apps,
        browser,
        sessions,
        ...(editors ? { editors } : {}),
        signal: job.signal,
      })
      .catch(() => false);
    if (!instant) return;
    await sleep(Math.max(0, this.#jobStarted + config.agent.interrupt_after_ms - Date.now()));
    if (this.#job !== job || !this.#queue.some((q) => q.utterance === utterance)) return;
    log.info({ raw: utterance.raw }, "interrupted the running request");
    job.abort();
  }

  #clearQueue(reason: string): void {
    if (this.#queue.length === 0) return;
    const dropped = this.#queue.splice(0);
    this.#deps.log.info({ count: dropped.length, reason }, "queue cleared");
    for (const item of dropped) item.resolve(reason);
  }

  #runNextQueued(): void {
    if (this.#job || this.#confirmation || this.#queue.length === 0) return;
    const ttlMs = this.#deps.config.agent.queue_ttl_ms;
    const now = Date.now();
    while (this.#queue.length > 0) {
      const next = this.#queue.shift();
      if (!next) return;
      const waitedMs = now - next.enqueuedAt;
      if (waitedMs > ttlMs) {
        next.log.info({ raw: next.utterance.raw, waitedMs }, "dropped stale queued command");
        next.resolve("expired");
        continue;
      }
      void this.#runCommand(next.utterance, next.log).then(
        (result) => next.resolve(result),
        (error) => next.resolve(`failed: ${errorMessage(error)}`),
      );
      return;
    }
  }

  #control(command: Exclude<ControlCommand, "resume">): string {
    switch (command) {
      case "yes":
      case "no":
        if (!this.#confirmation) return `nothing to answer ${command} to`;
        this.#confirmation.answer(command === "yes");
        return command;
      case "stop":
        this.#clearQueue("cancelled");
        this.#confirmation?.answer(false);
        this.#job?.abort();
        this.#settle("stopped");
        return "stopped";
      case "sleep":
        this.#clearQueue("cancelled");
        this.#job?.abort();
        void this.stopListening();
        return "microphone off";
    }
  }

  async #runCommand(utterance: Utterance, log: Logger): Promise<string> {
    const job = new AbortController();
    this.#job = job;
    this.#jobStarted = Date.now();
    clearTimeout(this.#messageTimer);
    const { config, desktop, router, apps, browser, sessions, editors, view, captureScreen } =
      this.#deps;
    const started = performance.now();
    const elapsed = () => Math.round(performance.now() - started);
    let latestCheck: string | undefined;
    try {
      this.#setStatus("thinking", utterance.text);
      const snapshot = lazySnapshot(desktop.wm, job.signal);
      const recentHistory = this.#memory.recent();
      const context = {
        snapshot,
        apps,
        browser,
        sessions,
        ...(editors ? { editors } : {}),
        ...(recentHistory.length ? { recentHistory } : {}),
        signal: job.signal,
      };
      const intent = await router.resolve(utterance, context);
      const resolveMs = elapsed();
      let request = utterance;
      let resume: ResumeState | undefined;
      if (intent.kind === "control") {
        if (intent.command !== "resume") return this.#control(intent.command);
        const unfinished = this.#unfinished;
        this.#unfinished = undefined;
        if (!unfinished || unfinished.until < Date.now()) {
          this.#settle("nothing to continue");
          return "nothing to continue";
        }
        request = unfinished.utterance;
        resume = unfinished.resume;
        latestCheck = lastCheck(resume.rounds);
        log.info({ request: request.raw, rounds: resume.rounds.length }, "resuming");
      }
      if (intent.kind === "ignore") {
        log.info({ text: utterance.text, reason: intent.reason }, "no command");
        if (intent.cutOff)
          this.#cutOff = { utterance, until: Date.now() + config.agent.cut_off_ms };
        this.#settle(intent.cutOff ? `${utterance.text} …` : `? ${utterance.text}`);
        return intent.reason;
      }
      if (intent.kind === "plan") this.#unfinished = undefined; // "keep going" means this one now
      const { agent } = config;
      const result = await runRounds(
        intent.kind === "plan" ? intent.plan : undefined,
        request,
        {
          desktop,
          apps,
          browser,
          sessions,
          ...(editors ? { editors } : {}),
          router,
          executor: this.#executor,
          ...(view ? { view } : {}),
          ...(captureScreen ? { captureScreen } : {}),
          ...(recentHistory.length ? { recentHistory } : {}),
          pageItems: config.integrations.browser.page_items,
        },
        job.signal,
        {
          limits: {
            maxRounds: agent.max_rounds,
            timeBudgetMs: agent.time_budget_ms,
            historyRounds: agent.history_rounds,
          },
          ...(resume ? { resume } : {}),
          onPlan: (plan, round) => {
            const summary = this.#summarize(plan);
            log.info({ origin: plan.origin, steps: plan.steps, round, resolveMs }, "running");
            this.#setStatus("acting", summary);
          },
          onStepError: (step, error, round) => {
            log.warn({ action: step.action, error: errorMessage(error), round }, "step failed");
          },
          onRound: (record) => {
            if (record.check) latestCheck = record.check;
            if (record.check || record.error || record.verify) log.info(record, "round checked");
          },
        },
      );
      const focusedWin = await snapshot()
        .then((s) => s.focused)
        .catch(() => undefined);
      const focusedLabel = focusedWin
        ? `${focusedWin.app}${focusedWin.title ? ` "${focusedWin.title}"` : ""} on Workspace ${focusedWin.workspace}`
        : undefined;
      this.#memory.record({
        request: request.raw,
        actions: result.rounds.flatMap((r) => r.steps),
        outcome: result.outcome,
        ...(result.outcome !== "done" ? { reason: result.reason } : {}),
        ...(focusedLabel ? { focused: focusedLabel } : {}),
      });
      if (result.outcome !== "done") return this.#unfinishedRequest(request, result, log);
      const summary = result.plans
        .filter((p) => p.steps.length > 0)
        .map((p) => this.#summarize(p))
        .join(", ");
      const { reason } = result;
      log.info({ resolveMs, rounds: result.plans.length, totalMs: elapsed(), reason }, "done");
      this.#settle(summary);
      return `done: ${summary}`;
    } catch (error) {
      if (isAbortLike(error) || job.signal.aborted) {
        this.#settle("cancelled");
        return "cancelled";
      }
      this.#memory.record({
        request: utterance.raw,
        actions: [],
        outcome: "failed",
        reason: errorMessage(error),
      });
      log.warn(
        {
          error: errorMessage(error),
          text: utterance.text,
          ...(latestCheck ? { check: latestCheck } : {}),
        },
        "command failed",
      );
      this.#fail(errorMessage(error));
      return `failed: ${errorMessage(error)}`;
    } finally {
      if (this.#job === job) {
        this.#job = undefined;
        // `voxwm run` while off also loads models.
        if (!this.isListening) this.#models.release();
        this.#runNextQueued();
      }
    }
  }

  /** A request stopped before it was done: keep it for "keep going", and say what's left. */
  #unfinishedRequest(utterance: Utterance, result: LoopResult, log: Logger): string {
    const { config } = this.#deps;
    if (result.rounds.length > 0) {
      this.#unfinished = {
        utterance,
        resume: {
          rounds: result.rounds,
          ...(result.remaining ? { remaining: result.remaining } : {}),
        },
        until: Date.now() + config.agent.resume_ms,
      };
    }
    if (result.outcome === "stopped") {
      log.info({ request: utterance.raw, reason: result.reason }, "stopped");
      this.#settle("cancelled");
      return "cancelled";
    }
    const { outcome, remaining, rounds } = result;
    const reason = result.reason.replace(/[.!\s]+$/, "");
    const check = lastCheck(rounds);
    log.warn(
      {
        request: utterance.raw,
        outcome,
        reason,
        ...(remaining ? { remaining } : {}),
        ...(check ? { check } : {}),
        rounds: rounds.length,
      },
      "not finished",
    );
    const left = remaining ? ` Left to do: ${remaining}.` : "";
    this.#setStatus("error", `not finished: ${reason}`);
    if (config.ui.notify) {
      this.#deps.notifier.notify(
        "voxwm: couldn't finish",
        `"${utterance.raw}": ${reason}.${left} Say "keep going" to try again.`,
        "normal",
      );
    }
    this.#scheduleSettle();
    return `${outcome === "failed" ? "failed" : "gave up"}: ${reason}`;
  }

  #summarize(plan: Plan): string {
    return plan.steps.map((step) => this.#executor.describe(step)).join(", ");
  }

  #confirm(question: string, signal: AbortSignal): Promise<boolean> {
    const { config, notifier } = this.#deps;
    return new Promise((resolve) => {
      const finish = (yes: boolean) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.#confirmation = undefined;
        if (!signal.aborted) this.#setStatus("acting");
        resolve(yes);
      };
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(false), config.safety.confirm_timeout_ms);
      signal.addEventListener("abort", onAbort, { once: true });
      this.#confirmation = { answer: finish };
      this.#setStatus("confirming", question);
      if (config.ui.notify)
        notifier.notify(
          "voxwm",
          `${question}\nSay yes or no.`,
          "critical",
          config.safety.confirm_timeout_ms,
        );
    });
  }

  #fail(message: string): void {
    this.#setStatus("error", message);
    if (this.#deps.config.ui.notify) this.#deps.notifier.notify("voxwm", message, "normal");
    this.#scheduleSettle();
  }

  /** Shows a message briefly without changing what the daemon is doing. */
  #flash(message: string): void {
    this.#setStatus(this.#status.phase, message);
  }

  /** Back to listening (or off), optionally showing a message for a few seconds. */
  #settle(message?: string): void {
    this.#setStatus(this.isListening ? "listening" : "off", message);
    if (message) this.#scheduleSettle();
  }

  #scheduleSettle(): void {
    clearTimeout(this.#messageTimer);
    this.#messageTimer = setTimeout(() => {
      if (!this.#job && !this.#confirmation)
        this.#setStatus(this.isListening ? "listening" : "off");
    }, this.#deps.config.ui.message_ms);
  }

  #setStatus(phase: Phase, message?: string): void {
    this.#status = { phase, ...(message ? { message } : {}), updatedAt: Date.now() };
    this.#events.emit("status", this.#status);
  }
}
