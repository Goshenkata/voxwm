/** voxwm works in 16 kHz mono, what both Silero and Whisper expect. */
export const SAMPLE_RATE = 16_000;
/** Silero's window at 16 kHz: 32 ms. */
export const FRAME_SAMPLES = 512;

export interface AudioStream {
  /** Frames of FRAME_SAMPLES samples in [-1, 1]. Ends when the stream is closed. */
  readonly frames: AsyncIterable<Float32Array>;
  close(): Promise<void>;
}

/** Something that can open the microphone. Closing the stream releases it. */
export interface AudioSource {
  open(): AudioStream;
}

export interface VoiceDetector {
  /** Probability in [0, 1] that the frame contains speech. Frames must arrive in order. */
  probability(frame: Float32Array): Promise<number>;
  reset(): void;
}
