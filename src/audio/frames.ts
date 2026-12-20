import { FRAME_SAMPLES } from "./types.ts";

/** Turns a byte stream of signed 16-bit little-endian PCM into fixed-size float frames. */
export async function* pcm16Frames(
  chunks: AsyncIterable<Buffer>,
  frameSamples = FRAME_SAMPLES,
): AsyncGenerator<Float32Array> {
  const frameBytes = frameSamples * 2;
  let pending: Buffer = Buffer.alloc(0);
  for await (const chunk of chunks) {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    let offset = 0;
    while (pending.length - offset >= frameBytes) {
      const frame = new Float32Array(frameSamples);
      for (let i = 0; i < frameSamples; i++) frame[i] = pending.readInt16LE(offset + i * 2) / 32768;
      yield frame;
      offset += frameBytes;
    }
    pending = pending.subarray(offset);
  }
}

/** Splits a whole recording into frames, dropping a partial last frame. */
export function* splitFrames(samples: Float32Array, frameSamples = FRAME_SAMPLES) {
  for (let start = 0; start + frameSamples <= samples.length; start += frameSamples) {
    yield samples.subarray(start, start + frameSamples);
  }
}

export function concatFrames(frames: readonly Float32Array[]): Float32Array {
  const out = new Float32Array(frames.reduce((n, f) => n + f.length, 0));
  let offset = 0;
  for (const frame of frames) {
    out.set(frame, offset);
    offset += frame.length;
  }
  return out;
}
