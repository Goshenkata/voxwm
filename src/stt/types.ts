export interface TranscribeOptions {
  readonly signal?: AbortSignal | undefined;
  /** Dynamic per-utterance prompt/context hint (apps, active sessions, open files). */
  readonly context?: string | undefined;
}

export interface Transcriber {
  /** Text for one utterance of 16 kHz mono audio. */
  transcribe(audio: Float32Array, options?: AbortSignal | TranscribeOptions): Promise<string>;
  /** Optional hint that speech may arrive soon (e.g. preload an idle-offloaded STT server). */
  warmup?(signal?: AbortSignal): Promise<void>;
  /** Optional: free the speech model's memory until it's next needed. */
  unload?(signal?: AbortSignal): Promise<void>;
}
