export interface TranscribeOptions {
  readonly signal?: AbortSignal | undefined;
  /** Dynamic per-utterance prompt/context hint (apps, active sessions, open files). */
  readonly context?: string | undefined;
}

export interface Transcriber {
  /** Text for one utterance of 16 kHz mono audio. */
  transcribe(audio: Float32Array, options?: AbortSignal | TranscribeOptions): Promise<string>;
}
