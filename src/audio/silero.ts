/**
 * Silero VAD (v5/v6 ONNX) through onnxruntime. Each call takes 512 new samples; the model also
 * sees the previous 64 samples as context and carries an internal state between calls.
 */
import { access } from "node:fs/promises";
import ort, { type InferenceSession } from "onnxruntime-node";
import { FRAME_SAMPLES, SAMPLE_RATE, type VoiceDetector } from "./types.ts";

const CONTEXT_SAMPLES = 64;
const STATE_SHAPE = [2, 1, 128] as const;

export class SileroVad implements VoiceDetector {
  private state = new Float32Array(2 * 128);
  private context = new Float32Array(CONTEXT_SAMPLES);
  private readonly input = new Float32Array(CONTEXT_SAMPLES + FRAME_SAMPLES);
  private readonly sampleRate = new ort.Tensor(
    "int64",
    BigInt64Array.from([BigInt(SAMPLE_RATE)]),
    [],
  );

  private readonly session: InferenceSession;

  private constructor(session: InferenceSession) {
    this.session = session;
  }

  static async load(modelPath: string): Promise<SileroVad> {
    try {
      await access(modelPath);
    } catch {
      throw new Error(`Silero model not found at ${modelPath}. Run: voxwm fetch-models`);
    }
    const session = await ort.InferenceSession.create(modelPath, {
      intraOpNumThreads: 1,
      interOpNumThreads: 1,
      executionMode: "sequential",
    });
    return new SileroVad(session);
  }

  async probability(frame: Float32Array): Promise<number> {
    if (frame.length !== FRAME_SAMPLES) {
      throw new Error(`Silero needs ${FRAME_SAMPLES}-sample frames, got ${frame.length}`);
    }
    this.input.set(this.context, 0);
    this.input.set(frame, CONTEXT_SAMPLES);
    const result = await this.session.run({
      input: new ort.Tensor("float32", this.input.slice(), [1, this.input.length]),
      state: new ort.Tensor("float32", this.state, [...STATE_SHAPE]),
      sr: this.sampleRate,
    });
    const output = result.output?.data;
    const state = result.stateN?.data;
    if (!(output instanceof Float32Array) || !(state instanceof Float32Array)) {
      throw new Error("Silero model returned unexpected outputs");
    }
    this.state = new Float32Array(state);
    this.context = this.input.slice(this.input.length - CONTEXT_SAMPLES);
    return output[0] ?? 0;
  }

  reset(): void {
    this.state = new Float32Array(2 * 128);
    this.context = new Float32Array(CONTEXT_SAMPLES);
  }
}
