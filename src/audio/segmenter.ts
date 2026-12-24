/**
 * Cuts a live stream into utterances from per-frame speech probabilities. Pure and synchronous, so
 * the endpointing rules are easy to test.
 *
 * - Speech begins ("speech-onset") when a frame reaches `threshold`; frames from just before are
 *   kept (pre-roll).
 * - It only counts ("speech-start") once it has lasted `minSpeechMs`, so short noises are dropped
 *   ("discarded" instead of "utterance").
 * - It ends after `minSilenceMs` below `threshold - 0.15` (hysteresis), or at `maxUtteranceMs`.
 */
import { concatFrames } from "./frames.ts";
import { FRAME_SAMPLES, SAMPLE_RATE } from "./types.ts";

export interface SegmenterOptions {
  readonly threshold: number;
  readonly minSpeechMs: number;
  readonly minSilenceMs: number;
  readonly preRollMs: number;
  readonly postRollMs: number;
  readonly maxUtteranceMs: number;
  /** Optional minimum frame RMS (0..1); quieter frames are treated as silence (0 = off). */
  readonly minRms?: number | undefined;
  /** Speech whose loudest frame stays below this RMS is discarded: models invent words for it. */
  readonly minPeakRms?: number | undefined;
}

export type SegmenterEvent =
  /** The first frame of possible speech: for things that must start at once (handing off to an
   * app's own voice input). Followed by "discarded" if it turns out to be a noise. */
  | { readonly type: "speech-onset" }
  | { readonly type: "speech-start" }
  | { readonly type: "utterance"; readonly audio: Float32Array; readonly durationMs: number }
  | { readonly type: "discarded"; readonly durationMs: number };

const FRAME_MS = (FRAME_SAMPLES / SAMPLE_RATE) * 1000;
const frames = (ms: number) => Math.max(1, Math.round(ms / FRAME_MS));

function frameRms(frame: Float32Array): number {
  if (frame.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < frame.length; i++) {
    const s = frame[i] ?? 0;
    sum += s * s;
  }
  return Math.sqrt(sum / frame.length);
}

export class UtteranceSegmenter {
  private readonly negThreshold: number;
  private preRoll: Float32Array[] = [];
  private speech: Float32Array[] | undefined;
  private speechFrames = 0;
  private peakRms = 0;
  private silenceFrames = 0;
  private started = false;

  private readonly base: SegmenterOptions;
  private options: SegmenterOptions;

  constructor(options: SegmenterOptions) {
    this.base = options;
    this.options = options;
    this.negThreshold = Math.max(0.01, options.threshold - 0.15);
  }

  /** Changes when the current and later utterances end (longer pauses for dictation); no
   * argument goes back to the settings. */
  setEndpointing(overrides?: Partial<Pick<SegmenterOptions, "minSilenceMs" | "maxUtteranceMs">>) {
    this.options = { ...this.base, ...overrides };
  }

  get inSpeech(): boolean {
    return this.started;
  }

  push(frame: Float32Array, probability: number): SegmenterEvent[] {
    const o = this.options;
    const rms = frameRms(frame);
    const effectiveProb = o.minRms && o.minRms > 0 && rms < o.minRms ? 0 : probability;
    if (!this.speech) {
      if (effectiveProb < o.threshold) {
        this.preRoll.push(frame);
        if (this.preRoll.length > frames(o.preRollMs)) this.preRoll.shift();
        return [];
      }
      this.speech = [...this.preRoll, frame];
      this.preRoll = [];
      this.peakRms = rms;
      this.speechFrames = 1;
      this.silenceFrames = 0;
      return [{ type: "speech-onset" }, ...this.checkStart()];
    }

    this.speech.push(frame);
    this.peakRms = Math.max(this.peakRms, rms);
    if (effectiveProb >= o.threshold) {
      this.speechFrames++;
      this.silenceFrames = 0;
    } else if (effectiveProb < this.negThreshold) {
      this.silenceFrames++;
    }
    const events = this.checkStart();
    if (this.silenceFrames >= frames(o.minSilenceMs)) events.push(this.finish(this.silenceFrames));
    else if (this.speech.length >= frames(o.maxUtteranceMs)) events.push(this.finish(0));
    return events;
  }

  /** Ends any speech in progress, e.g. when listening is switched off. */
  flush(): SegmenterEvent[] {
    return this.speech ? [this.finish(this.silenceFrames)] : [];
  }

  reset(): void {
    this.preRoll = [];
    this.speech = undefined;
    this.started = false;
  }

  private checkStart(): SegmenterEvent[] {
    if (this.started || this.speechFrames < frames(this.options.minSpeechMs)) return [];
    this.started = true;
    return [{ type: "speech-start" }];
  }

  private finish(trailingSilence: number): SegmenterEvent {
    const all = this.speech ?? [];
    const keep = all.length - Math.max(0, trailingSilence - frames(this.options.postRollMs));
    const audio = concatFrames(all.slice(0, keep));
    const durationMs = Math.round((audio.length / SAMPLE_RATE) * 1000);
    const started = this.started && this.peakRms >= (this.options.minPeakRms ?? 0);
    this.reset();
    return started ? { type: "utterance", audio, durationMs } : { type: "discarded", durationMs };
  }
}
