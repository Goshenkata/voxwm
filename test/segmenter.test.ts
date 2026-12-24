import { describe, expect, it } from "vitest";
import { type SegmenterEvent, UtteranceSegmenter } from "../src/audio/segmenter.ts";
import { FRAME_SAMPLES } from "../src/audio/types.ts";

const FRAME_MS = 32;
const options = {
  threshold: 0.5,
  minSpeechMs: 200,
  minSilenceMs: 700,
  preRollMs: 300,
  postRollMs: 150,
  maxUtteranceMs: 15_000,
};

/** Feeds probabilities given as [probability, milliseconds] runs; returns the events. */
function feed(runs: [number, number][], segmenter = new UtteranceSegmenter(options)) {
  const events: SegmenterEvent[] = [];
  for (const [p, ms] of runs) {
    for (let i = 0; i < Math.round(ms / FRAME_MS); i++) {
      events.push(...segmenter.push(new Float32Array(FRAME_SAMPLES).fill(p), p));
    }
  }
  return events;
}

/** Event types, leaving out the onset (tested on its own). */
const types = (events: SegmenterEvent[]) =>
  events.map((e) => e.type).filter((t) => t !== "speech-onset");

describe("UtteranceSegmenter", () => {
  it("cuts one utterance after enough silence", () => {
    const events = feed([
      [0, 500],
      [0.9, 1000],
      [0.05, 800],
    ]);
    expect(types(events)).toEqual(["speech-start", "utterance"]);
    const utterance = events.find((e) => e.type === "utterance") as Extract<
      SegmenterEvent,
      { type: "utterance" }
    >;
    // pre-roll + speech + post-roll, not the whole trailing silence
    expect(utterance.durationMs).toBeGreaterThan(1000 + 250);
    expect(utterance.durationMs).toBeLessThan(1000 + 300 + 150 + 100);
  });

  it("keeps a short pause (an 'um') inside one utterance", () => {
    const events = feed([
      [0.9, 600],
      [0.05, 400],
      [0.9, 600],
      [0.05, 800],
    ]);
    expect(types(events)).toEqual(["speech-start", "utterance"]);
  });

  it("splits two commands separated by a long pause", () => {
    const events = feed([
      [0.9, 600],
      [0.05, 900],
      [0.9, 600],
      [0.05, 900],
    ]);
    expect(types(events)).toEqual(["speech-start", "utterance", "speech-start", "utterance"]);
  });

  it("signals the onset at the first speech frame, before speech counts", () => {
    const segmenter = new UtteranceSegmenter(options);
    const frame = new Float32Array(FRAME_SAMPLES);
    expect(segmenter.push(frame, 0.1)).toEqual([]);
    expect(segmenter.push(frame, 0.9)).toEqual([{ type: "speech-onset" }]);
    expect(segmenter.push(frame, 0.9)).toEqual([]);
    const all = feed([[0.9, 300]], segmenter).map((e) => e.type);
    expect(all).toEqual(["speech-start"]);
  });

  it("follows a noise's onset with discarded", () => {
    const all = feed([
      [0.9, 64],
      [0.05, 800],
    ]).map((e) => e.type);
    expect(all).toEqual(["speech-onset", "discarded"]);
  });

  it("gives onset and start together when min speech is one frame", () => {
    const segmenter = new UtteranceSegmenter({ ...options, minSpeechMs: 1 });
    expect(segmenter.push(new Float32Array(FRAME_SAMPLES), 0.9).map((e) => e.type)).toEqual([
      "speech-onset",
      "speech-start",
    ]);
  });

  it("discards blips shorter than min speech", () => {
    expect(
      types(
        feed([
          [0.9, 64],
          [0.05, 800],
        ]),
      ),
    ).toEqual(["discarded"]);
  });

  it("does not end speech on probabilities between the two thresholds", () => {
    const events = feed([
      [0.9, 400],
      [0.4, 1000], // below threshold, above threshold - 0.15
      [0.05, 800],
    ]);
    expect(types(events)).toEqual(["speech-start", "utterance"]);
  });

  it("forces an end at the maximum length", () => {
    const segmenter = new UtteranceSegmenter({ ...options, maxUtteranceMs: 1000 });
    expect(types(feed([[0.9, 2100]], segmenter))).toEqual([
      "speech-start",
      "utterance",
      "speech-start",
      "utterance",
    ]);
  });

  it("flush ends speech in progress", () => {
    const segmenter = new UtteranceSegmenter(options);
    feed([[0.9, 500]], segmenter);
    expect(types(segmenter.flush())).toEqual(["utterance"]);
    expect(segmenter.flush()).toEqual([]);
  });

  it("discards speech that never gets loud enough", () => {
    const say = (level: number) => {
      const segmenter = new UtteranceSegmenter({ ...options, minPeakRms: 0.015 });
      const events: SegmenterEvent[] = [];
      for (let i = 0; i < 60; i++)
        events.push(
          ...segmenter.push(
            new Float32Array(FRAME_SAMPLES).fill(i < 30 ? level : 0),
            i < 30 ? 0.9 : 0,
          ),
        );
      return types(events).at(-1);
    };
    expect(say(0.009)).toBe("discarded");
    expect(say(0.05)).toBe("utterance");
  });
});
