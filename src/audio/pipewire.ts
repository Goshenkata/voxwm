import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable } from "node:stream";
import type { AudioNodeProbe, EchoCancelRunner, EchoCancelSession } from "./aec.ts";
import { pcm16Frames } from "./frames.ts";
import { type AudioSource, type AudioStream, SAMPLE_RATE } from "./types.ts";

export interface PipeWireEchoCancelOptions {
  readonly source: string;
  readonly probe: AudioNodeProbe;
  /** Optional on-demand AEC client runner used when the source isn't already in PipeWire. */
  readonly runner?: EchoCancelRunner | undefined;
  readonly onFallback?: ((source: string, reason?: string) => void) | undefined;
}

export interface PipeWireSourceOptions {
  readonly target?: string | undefined;
  readonly echoCancel?: PipeWireEchoCancelOptions | undefined;
}

/** Records from PipeWire with pw-record. The microphone is open only while a stream is. */
export class PipeWireSource implements AudioSource {
  readonly #target: string | undefined;
  readonly #echoCancel: PipeWireEchoCancelOptions | undefined;
  #warnedFallback = false;

  constructor(targetOrOptions?: string | PipeWireSourceOptions) {
    if (typeof targetOrOptions === "string" || targetOrOptions === undefined) {
      this.#target = targetOrOptions;
      this.#echoCancel = undefined;
    } else {
      this.#target = targetOrOptions.target;
      this.#echoCancel = targetOrOptions.echoCancel;
    }
  }

  async #prepareTarget(signal: AbortSignal): Promise<{
    readonly target?: string | undefined;
    readonly session?: EchoCancelSession | undefined;
  }> {
    if (this.#target) return { target: this.#target };
    if (!this.#echoCancel) return {};
    const { source, probe, runner, onFallback } = this.#echoCancel;
    if (await probe.hasSource(source, signal)) return { target: source };
    if (runner) {
      try {
        const session = await runner.start(source, signal);
        return { target: source, session };
      } catch (error) {
        if (!signal.aborted && !this.#warnedFallback) {
          this.#warnedFallback = true;
          onFallback?.(source, error instanceof Error ? error.message : String(error));
        }
        return {};
      }
    }
    if (!this.#warnedFallback) {
      this.#warnedFallback = true;
      onFallback?.(source);
    }
    return {};
  }

  open(): AudioStream {
    let closing = false;
    const abort = new AbortController();
    let child: ChildProcessByStdio<null, Readable, Readable> | undefined;
    let session: EchoCancelSession | undefined;
    let exited: Promise<void> = Promise.resolve();
    const prepareTarget = (signal: AbortSignal) => this.#prepareTarget(signal);

    async function* frames() {
      const prepared = await prepareTarget(abort.signal);
      session = prepared.session;
      if (closing) {
        await session?.stop();
        return;
      }
      const target = prepared.target;
      const args = ["--raw", "--rate", String(SAMPLE_RATE), "--channels", "1", "--format", "s16"];
      if (target?.endsWith(".monitor")) {
        // "<sink>.monitor" (PulseAudio naming) records what a sink plays, e.g. a test sink.
        args.push("-P", "{ stream.capture.sink = true }", "--target", target.slice(0, -8));
      } else if (target) {
        args.push("--target", target);
      }
      args.push("-");
      const proc: ChildProcessByStdio<null, Readable, Readable> = spawn("pw-record", args, {
        stdio: ["ignore", "pipe", "pipe"],
      });
      child = proc;
      let stderr = "";
      proc.stderr.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-2000);
      });
      exited = new Promise<void>((resolve) => proc.once("close", () => resolve()));
      try {
        yield* pcm16Frames(proc.stdout);
        if (!closing) throw new Error(`pw-record stopped: ${stderr.trim() || "no reason given"}`);
      } finally {
        await session?.stop();
        session = undefined;
      }
    }

    return {
      frames: frames(),
      close: async () => {
        closing = true;
        abort.abort();
        if (child && child.exitCode === null) child.kill("SIGTERM");
        await exited;
        await session?.stop();
        session = undefined;
      },
    };
  }
}
