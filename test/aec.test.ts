import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_AEC_SOURCE,
  installAecConfig,
  parsePwDumpNodeNames,
  renderAecClientConfig,
  renderAecConfig,
  uninstallAecConfig,
} from "../src/audio/aec.ts";
import { UtteranceSegmenter } from "../src/audio/segmenter.ts";
import { FRAME_SAMPLES } from "../src/audio/types.ts";

describe("PipeWire AEC3 config", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it("renders valid WebRTC AEC3 monitor-mode PipeWire drop-in without deprecated keys", () => {
    const conf = renderAecConfig();
    expect(conf).toContain("libpipewire-module-echo-cancel");
    expect(conf).toContain("library.name = aec/libspa-aec-webrtc");
    expect(conf).toContain("monitor.mode = true");
    expect(conf).toContain("node.latency = 960/48000");
    expect(conf).toContain(`node.name = "${DEFAULT_AEC_SOURCE}"`);
    expect(conf).toContain("priority.session = 0");
    expect(conf).toContain("priority.driver = 0");
    expect(conf).toContain("node.passive = true");
    expect(conf).not.toContain("webrtc.extended_filter");

    const clientConf = renderAecClientConfig();
    expect(clientConf).toContain("libpipewire-module-protocol-native");
    expect(clientConf).toContain("libpipewire-module-client-node");
    expect(clientConf).toContain("libpipewire-module-echo-cancel");
    expect(clientConf).toContain(`node.name = "${DEFAULT_AEC_SOURCE}"`);
  });

  it("installs and uninstalls the drop-in file cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "voxwm-aec-test-"));
    dirs.push(dir);
    const target = join(dir, "pipewire.conf.d", "60-voxwm-echo-cancel.conf");

    const installed = await installAecConfig({ path: target, sourceName: "custom_aec_src" });
    expect(installed).toEqual({ path: target, source: "custom_aec_src", restarted: false });
    const content = await readFile(target, "utf8");
    expect(content).toContain('node.name = "custom_aec_src"');

    const removed = await uninstallAecConfig({ path: target });
    expect(removed).toEqual({ path: target, removed: true, restarted: false });
    await expect(access(target)).rejects.toThrow();

    const again = await uninstallAecConfig({ path: target });
    expect(again.removed).toBe(false);
  });

  it("parses PipeWire node.name entries from pw-dump JSON", () => {
    const dump = JSON.stringify([
      { id: 1, type: "PipeWire:Interface:Core" },
      { id: 42, info: { props: { "node.name": "alsa_input.pci-0000" } } },
      { id: 43, info: { props: { "node.name": DEFAULT_AEC_SOURCE } } },
    ]);
    const names = parsePwDumpNodeNames(dump);
    expect(names.has(DEFAULT_AEC_SOURCE)).toBe(true);
    expect(names.has("alsa_input.pci-0000")).toBe(true);
    expect(names.has("nonexistent")).toBe(false);
  });
});

describe("UtteranceSegmenter minRms energy floor", () => {
  it("ignores quiet frames below minRms even when VAD probability is high", () => {
    const seg = new UtteranceSegmenter({
      threshold: 0.5,
      minSpeechMs: 64,
      minSilenceMs: 64,
      preRollMs: 32,
      postRollMs: 32,
      maxUtteranceMs: 2000,
      minRms: 0.02,
    });
    const quiet = new Float32Array(FRAME_SAMPLES).fill(0.005); // RMS 0.005 < 0.02
    const loud = new Float32Array(FRAME_SAMPLES).fill(0.1); // RMS 0.1 >= 0.02

    expect(seg.push(quiet, 0.95)).toEqual([]);
    expect(seg.push(quiet, 0.95)).toEqual([]);
    expect(seg.inSpeech).toBe(false);

    expect(seg.push(loud, 0.9)).toEqual([{ type: "speech-onset" }]);
    expect(seg.push(loud, 0.9)).toEqual([{ type: "speech-start" }]);
    expect(seg.inSpeech).toBe(true);
  });
});
