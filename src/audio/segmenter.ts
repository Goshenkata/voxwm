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

export class UtteranceSegmenter {
  private readonly negThreshold: number;
  private preRoll: Float32Array[] = [];
  private speech: Float32Array[] | undefined;
  private speechFrames = 0;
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
    if (!this.speech) {
      if (probability < o.threshold) {
        this.preRoll.push(frame);
        if (this.preRoll.length > frames(o.preRollMs)) this.preRoll.shift();
        return [];
      }
      this.speech = [...this.preRoll, frame];
      this.preRoll = [];
      this.speechFrames = 1;
      this.silenceFrames = 0;
      return [{ type: "speech-onset" }, ...this.checkStart()];
    }

    this.speech.push(frame);
    if (probability >= o.threshold) {
      this.speechFrames++;
      this.silenceFrames = 0;
    } else if (probability < this.negThreshold) {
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
    const started = this.started;
    this.reset();
    return started ? { type: "utterance", audio, durationMs } : { type: "discarded", durationMs };
  }
}
