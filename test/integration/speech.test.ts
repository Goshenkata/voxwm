/**
 * Real speech end to end: synthesized voices → Silero VAD → whisper-server → rules → steps.
 * Needs espeak-ng, RHVoice, ffmpeg, the Silero model and a running whisper-server, so it only runs
 * with VOXWM_INTEGRATION=1 (`npm run test:integration`).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Step } from "../../src/actions/schema.ts";
import { decodeAudioFile, segmentRecording } from "../../src/audio/offline.ts";
import { SileroVad } from "../../src/audio/silero.ts";
import { SAMPLE_RATE } from "../../src/audio/types.ts";
import { loadConfig } from "../../src/config/load.ts";
import type { Config } from "../../src/config/schema.ts";
import { segmenterOptions } from "../../src/daemon/tools.ts";
import { toUtterance } from "../../src/intent/normalize.ts";
import { BUILTIN_RULES, RuleResolver } from "../../src/intent/rules.ts";
import { WhisperServerTranscriber } from "../../src/stt/whisper-server.ts";
import { run } from "../../src/util/process.ts";
import { resolveContext, windowInfo } from "../helpers.ts";

const enabled = process.env.VOXWM_INTEGRATION === "1";

const VOICES = {
  espeak: (text: string, out: string) =>
    run("espeak-ng", ["-v", "en-us", "-s", "160", "-w", out, text]),
  rhvoice: (text: string, out: string) =>
    run("RHVoice-test", ["-p", "slt", "-o", out], { input: text }),
} as const;

let dir: string;
let config: Config;
let vad: SileroVad;
let whisper: WhisperServerTranscriber;

/** Silence with faint noise, like a quiet room, so the VAD has something real to reject. */
function roomTone(seconds: number): Float32Array {
  return Float32Array.from(
    { length: Math.round(seconds * SAMPLE_RATE) },
    () => (Math.random() - 0.5) * 0.004,
  );
}

function join_(...parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

let counter = 0;
async function speak(voice: keyof typeof VOICES, text: string): Promise<Float32Array> {
  const file = join(dir, `${voice}-${counter++}.wav`);
  await VOICES[voice](text, file);
  return decodeAudioFile(file);
}

async function hear(recording: Float32Array): Promise<string[]> {
  const utterances = await segmentRecording(recording, vad, segmenterOptions(config));
  return Promise.all(utterances.map((u) => whisper.transcribe(u)));
}

const resolver = new RuleResolver(BUILTIN_RULES);
const context = resolveContext([windowInfo({ id: 2, app: "kitty", title: "shell" })]);

async function stepsFor(raw: string): Promise<readonly Step[] | undefined> {
  const intent = await resolver.resolve(toUtterance(raw), context);
  return intent?.kind === "plan" ? intent.plan.steps : undefined;
}

describe.runIf(enabled)("speech end to end", () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "voxwm-speech-"));
    config = await loadConfig();
    vad = await SileroVad.load(config.vad.model);
    whisper = new WhisperServerTranscriber({
      url: config.whisper.url,
      language: config.whisper.language,
      prompt: config.whisper.prompt,
      beamSize: config.whisper.beam_size,
      suppressNonSpeech: config.whisper.suppress_non_speech,
      noSpeechThreshold: config.whisper.no_speech_threshold,
      timeoutMs: config.whisper.timeout_ms,
    });
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const COMMANDS: [string, Step[]][] = [
    ["go to workspace three", [{ action: "focus_workspace", workspace: 3 }]],
    [
      "move this window to workspace two",
      [{ action: "move_to_workspace", workspace: 2, follow: false }],
    ],
    ["focus left", [{ action: "focus_direction", direction: "left" }]],
    ["toggle fullscreen", [{ action: "window", op: "fullscreen" }]],
    ["scroll down", [{ action: "scroll", direction: "down" }]],
    ["press control shift T", [{ action: "key", combos: ["ctrl+shift+t"] }]],
    ["switch to kitty", [{ action: "focus_window", query: "kitty" }]],
    ["stop listening", []],
  ];

  for (const voice of Object.keys(VOICES) as (keyof typeof VOICES)[]) {
    for (const [text, expected] of COMMANDS) {
      // Lone letters are Whisper's weak spot: espeak's robotic "T" comes back as "D".
      const skip = voice === "espeak" && /\b[a-z]$/i.test(text);
      it.skipIf(skip)(`${voice}: "${text}"`, async () => {
        const heard = await hear(join_(roomTone(0.6), await speak(voice, text), roomTone(1.2)));
        expect(heard, "exactly one utterance").toHaveLength(1);
        const raw = heard[0] ?? "";
        if (expected.length === 0) {
          const intent = await resolver.resolve(toUtterance(raw), context);
          expect(intent, raw).toEqual({ kind: "control", command: "sleep" });
        } else {
          expect(await stepsFor(raw), `heard "${raw}"`).toEqual(expected);
        }
      });
    }
  }

  it("splits two commands separated by a pause", async () => {
    const recording = join_(
      roomTone(0.5),
      await speak("rhvoice", "focus left"),
      roomTone(1.3),
      await speak("rhvoice", "go to workspace two"),
      roomTone(1.2),
    );
    const heard = await hear(recording);
    expect(heard).toHaveLength(2);
    expect(await stepsFor(heard[0] ?? "")).toEqual([
      { action: "focus_direction", direction: "left" },
    ]);
    expect(await stepsFor(heard[1] ?? "")).toEqual([{ action: "focus_workspace", workspace: 2 }]);
  });

  it("keeps a short hesitation inside one command", async () => {
    const recording = join_(
      roomTone(0.5),
      await speak("rhvoice", "go to"),
      // With RHVoice's own trailing and leading silence this is a ~0.4 s pause, under the
      // 0.5 s that ends a command. A pause over ~0.5 s splits it in two.
      roomTone(0.15),
      await speak("rhvoice", "workspace three"),
      roomTone(1.2),
    );
    const heard = await hear(recording);
    expect(heard).toHaveLength(1);
    expect(await stepsFor(heard[0] ?? "")).toEqual([{ action: "focus_workspace", workspace: 3 }]);
  });

  it("ignores room noise with no speech", async () => {
    expect(await hear(roomTone(3))).toEqual([]);
  });
});
