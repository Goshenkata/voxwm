export interface Transcriber {
  /** Text for one utterance of 16 kHz mono audio. */
  transcribe(audio: Float32Array, signal?: AbortSignal): Promise<string>;
}
