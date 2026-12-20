/** Running whole recordings through the live pipeline: for `voxwm transcribe` and the tests. */
import { run } from "../util/process.ts";
import { splitFrames } from "./frames.ts";
import { type SegmenterOptions, UtteranceSegmenter } from "./segmenter.ts";
import { SAMPLE_RATE, type VoiceDetector } from "./types.ts";

/** Decodes any audio file ffmpeg reads into 16 kHz mono samples. */
export async function decodeAudioFile(path: string): Promise<Float32Array> {
  const pcm = await run(
    "ffmpeg",
    [
      "-nostdin",
      "-loglevel",
      "error",
      "-i",
      path,
      "-f",
      "s16le",
      "-ac",
      "1",
      "-ar",
      String(SAMPLE_RATE),
      "-",
    ],
    { timeoutMs: 60_000 },
  );
  const samples = new Float32Array(Math.floor(pcm.length / 2));
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
  return samples;
}

/** The utterances the daemon would have cut from this recording. */
export async function segmentRecording(
  samples: Float32Array,
  vad: VoiceDetector,
  options: SegmenterOptions,
): Promise<Float32Array[]> {
  vad.reset();
  const segmenter = new UtteranceSegmenter(options);
  const utterances: Float32Array[] = [];
  const collect = (events: ReturnType<UtteranceSegmenter["push"]>) => {
    for (const event of events) if (event.type === "utterance") utterances.push(event.audio);
  };
  for (const frame of splitFrames(samples))
    collect(segmenter.push(frame, await vad.probability(frame)));
  collect(segmenter.flush());
  return utterances;
}
