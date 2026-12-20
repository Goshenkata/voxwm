import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { Executor } from "../src/actions/executor.ts";
import { actionHandlers } from "../src/actions/handlers.ts";
import { type ClipMetadata, type ClipRecorder, RingClipRecorder } from "../src/audio/clips.ts";
import type { AudioSource } from "../src/audio/types.ts";
import { FRAME_SAMPLES } from "../src/audio/types.ts";
import { EXAMPLE_CONFIG, parseConfig } from "../src/config/load.ts";
import { VoxDaemon } from "../src/daemon/daemon.ts";
import { IntentRouter } from "../src/intent/router.ts";
import { BUILTIN_RULES, RuleResolver } from "../src/intent/rules.ts";
import { SilentNotifier } from "../src/ui/notifier.ts";
import { fakeApps, fakeBrowser, fakeDesktop, fakeSessions } from "./helpers.ts";

describe("RingClipRecorder", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it("writes 16 kHz mono WAV + JSON metadata pairs and prunes oldest beyond maxClips", async () => {
    const base = await mkdtemp(join(tmpdir(), "voxwm-clips-test-"));
    dirs.push(base);
    const clipDir = join(base, "clips");

    let tick = 0;
    const recorder = new RingClipRecorder({
      dir: clipDir,
      maxClips: 2,
      now: () => new Date(Date.UTC(2026, 11, 20, 19, 0, tick++)),
    });
    const audio = new Float32Array([0, 0.25, -0.25, 0.5]);

    await recorder.save(audio, {
      req: "aaa111",
      timestamp: "2026-12-20T19:00:00.000Z",
      audioMs: 500,
      raw: "first",
      addressed: false,
      transcribeMs: 100,
    });
    await recorder.save(audio, {
      req: "bbb222",
      timestamp: "2026-12-20T19:00:01.000Z",
      audioMs: 600,
      raw: "second",
      addressed: false,
      transcribeMs: 110,
    });
    await recorder.save(audio, {
      req: "ccc333",
      timestamp: "2026-12-20T19:00:02.000Z",
      audioMs: 700,
      raw: "third",
      addressed: true,
      transcribeMs: 120,
    });

    const dirStat = await stat(clipDir);
    expect(dirStat.mode & 0o777).toBe(0o700);

    const files = (await readdir(clipDir)).sort();
    expect(files).toHaveLength(4);
    expect(files.some((f) => f.includes("aaa111"))).toBe(false);
    expect(files.some((f) => f.includes("bbb222") && f.endsWith(".wav"))).toBe(true);
    expect(files.some((f) => f.includes("ccc333") && f.endsWith(".json"))).toBe(true);

    const wavName = files.find((f) => f.includes("ccc333") && f.endsWith(".wav"));
    const jsonName = files.find((f) => f.includes("ccc333") && f.endsWith(".json"));
    expect(wavName).toBeDefined();
    expect(jsonName).toBeDefined();
    if (!wavName || !jsonName) return;

    const wavBuf = await readFile(join(clipDir, wavName));
    expect(wavBuf.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wavBuf.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(wavBuf.length).toBe(44 + audio.length * 2);

    const meta = JSON.parse(await readFile(join(clipDir, jsonName), "utf8")) as ClipMetadata;
    expect(meta).toMatchObject({
      req: "ccc333",
      raw: "third",
      addressed: true,
      audioMs: 700,
      transcribeMs: 120,
    });
  });

  it("expands ~ in audio.save_clips.dir and validates max_clips", async () => {
    const raw = parse(await readFile(EXAMPLE_CONFIG, "utf8")) as Record<string, unknown>;
    const cfg = parseConfig({
      ...raw,
      audio: { save_clips: { enabled: true, dir: "~/my-clips", max_clips: 25 } },
    });
    expect(cfg.audio.save_clips.enabled).toBe(true);
    expect(cfg.audio.save_clips.max_clips).toBe(25);
    expect(cfg.audio.save_clips.dir?.startsWith("/")).toBe(true);
    expect(cfg.audio.save_clips.dir?.endsWith("/my-clips")).toBe(true);

    expect(() =>
      parseConfig({ ...raw, audio: { save_clips: { enabled: true, max_clips: 0 } } }),
    ).toThrow(/max_clips/);
  });

  it("wires VoxDaemon utterances to the configured ClipRecorder without blocking commands", async () => {
    const raw = parse(await readFile(EXAMPLE_CONFIG, "utf8")) as Record<string, unknown>;
    const config = parseConfig({
      ...raw,
      vad: {
        ...(raw.vad as Record<string, unknown>),
        min_speech_ms: 32,
        min_silence_ms: 64,
        pre_roll_ms: 32,
        post_roll_ms: 32,
      },
    });
    const saved: { samples: number; meta: ClipMetadata }[] = [];
    const recorder: ClipRecorder = {
      async save(audio, meta) {
        saved.push({ samples: audio.length, meta });
      },
    };
    const { desktop } = fakeDesktop();
    const { apps } = fakeApps();
    const { browser } = fakeBrowser();
    const { sessions } = fakeSessions();
    let frameIndex = 0;
    const totalFrames = 6; // 2 speech + 4 silence
    const audioSource: AudioSource = {
      open() {
        return {
          frames: (async function* () {
            for (let i = 0; i < totalFrames; i++) {
              yield new Float32Array(FRAME_SAMPLES).fill(0.1);
            }
          })(),
          close: async () => {},
        };
      },
    };
    const daemon = new VoxDaemon({
      config,
      desktop,
      audio: audioSource,
      vad: {
        probability: async () => (frameIndex++ < 2 ? 0.9 : 0.05),
        reset: () => {},
      },
      transcriber: {
        transcribe: async () => "go to workspace 2",
      },
      clips: recorder,
      router: new IntentRouter([new RuleResolver(BUILTIN_RULES)]),
      voice: { voiceTarget: async () => undefined },
      apps,
      browser,
      sessions,
      notifier: new SilentNotifier(),
      log: pino({ enabled: false }),
      createExecutor: (confirm) =>
        new Executor({
          desktop,
          apps,
          locator: { locate: async () => undefined },
          browser,
          sessions,
          handlers: actionHandlers,
          policy: config.safety,
          confirm,
          notify: async () => {},
        }),
    });

    await daemon.startListening();
    await new Promise((r) => setTimeout(r, 80));
    await daemon.shutdown();

    expect(saved).toHaveLength(1);
    expect(saved[0]?.samples).toBeGreaterThan(0);
    expect(saved[0]?.meta.raw).toBe("go to workspace 2");
    expect(saved[0]?.meta.req).toMatch(/^[0-9a-f]{6}$/);
    expect(saved[0]?.meta.audioMs).toBeGreaterThan(0);
  });
});
