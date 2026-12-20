import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { pcm16Frames } from "./frames.ts";
import { type AudioSource, type AudioStream, SAMPLE_RATE } from "./types.ts";

/** Records from PipeWire with pw-record. The microphone is open only while a stream is. */
export class PipeWireSource implements AudioSource {
  readonly #target: string | undefined;

  constructor(target?: string) {
    this.#target = target;
  }

  open(): AudioStream {
    const args = ["--raw", "--rate", String(SAMPLE_RATE), "--channels", "1", "--format", "s16"];
    if (this.#target?.endsWith(".monitor")) {
      // "<sink>.monitor" (PulseAudio naming) records what a sink plays, e.g. a test sink.
      args.push("-P", "{ stream.capture.sink = true }", "--target", this.#target.slice(0, -8));
    } else if (this.#target) {
      args.push("--target", this.#target);
    }
    args.push("-");
    const child: ChildProcessByStdio<null, Readable, Readable> = spawn("pw-record", args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
    let closing = false;

    async function* frames() {
      yield* pcm16Frames(child.stdout);
      if (!closing) throw new Error(`pw-record stopped: ${stderr.trim() || "no reason given"}`);
    }

    return {
      frames: frames(),
      close: async () => {
        closing = true;
        if (child.exitCode === null) child.kill("SIGTERM");
        await exited;
      },
    };
  }
}
