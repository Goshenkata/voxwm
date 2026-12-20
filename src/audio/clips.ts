import { mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SAMPLE_RATE } from "./types.ts";
import { encodeWav } from "./wav.ts";

export interface ClipMetadata {
  readonly req: string;
  readonly timestamp: string;
  readonly audioMs: number;
  readonly raw?: string | undefined;
  readonly addressed?: boolean | undefined;
  readonly transcribeMs?: number | undefined;
  readonly handedOff?: string | undefined;
  readonly error?: string | undefined;
}

export interface ClipRecorder {
  /** Saves one utterance's 16 kHz mono audio alongside transcription metadata. */
  save(audio: Float32Array, meta: ClipMetadata): Promise<void>;
}

/** Default no-op recorder used when clip recording is off. */
export const NO_CLIP_RECORDER: ClipRecorder = {
  async save() {},
};

export interface RingClipRecorderOptions {
  readonly dir: string;
  readonly maxClips: number;
  readonly now?: (() => Date) | undefined;
}

function formatStamp(date: Date): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}-` +
    `${pad(date.getUTCMilliseconds(), 3)}`
  );
}

function safeId(req: string): string {
  return req.replace(/[^a-zA-Z0-9_-]/g, "") || "clip";
}

/**
 * Keeps the most recent utterances as 16 kHz mono WAV + JSON metadata pairs in a bounded ring
 * buffer. Point `dir` at tmpfs (e.g. `/tmp/voxwm-clips`) to keep recordings in RAM.
 */
export class RingClipRecorder implements ClipRecorder {
  readonly #dir: string;
  readonly #maxClips: number;
  readonly #now: () => Date;
  #seq = 0;
  #queue: Promise<void> = Promise.resolve();

  constructor(options: RingClipRecorderOptions) {
    this.#dir = options.dir;
    this.#maxClips = Math.max(1, options.maxClips);
    this.#now = options.now ?? (() => new Date());
  }

  save(audio: Float32Array, meta: ClipMetadata): Promise<void> {
    const task = this.#queue.then(() => this.#writeAndPrune(audio, meta));
    this.#queue = task.catch(() => {});
    return task;
  }

  async #writeAndPrune(audio: Float32Array, meta: ClipMetadata): Promise<void> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    const seq = String(++this.#seq).padStart(4, "0");
    const stem = `${formatStamp(this.#now())}-${seq}-${safeId(meta.req)}`;
    const wavPath = join(this.#dir, `${stem}.wav`);
    const metaPath = join(this.#dir, `${stem}.json`);
    const wav = encodeWav(audio, SAMPLE_RATE);
    const json = `${JSON.stringify(meta, null, 2)}\n`;
    await Promise.all([
      writeFile(wavPath, wav, { mode: 0o600 }),
      writeFile(metaPath, json, { mode: 0o600 }),
    ]);
    await this.#prune();
  }

  async #prune(): Promise<void> {
    const entries = await readdir(this.#dir);
    const wavs = entries.filter((name) => name.endsWith(".wav")).sort();
    const excess = wavs.length - this.#maxClips;
    if (excess <= 0) return;
    for (const wavName of wavs.slice(0, excess)) {
      const jsonName = `${wavName.slice(0, -4)}.json`;
      await Promise.all([
        unlink(join(this.#dir, wavName)).catch(() => {}),
        unlink(join(this.#dir, jsonName)).catch(() => {}),
      ]);
    }
  }
}
