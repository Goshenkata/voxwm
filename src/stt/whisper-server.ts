import { z } from "zod";
import { SAMPLE_RATE } from "../audio/types.ts";
import { encodeWav } from "../audio/wav.ts";
import type { TranscribeOptions, Transcriber } from "./types.ts";

export interface WhisperServerOptions {
  readonly url: string;
  readonly language: string;
  readonly prompt?: string | undefined;
  readonly beamSize?: number | undefined;
  readonly suppressNonSpeech?: boolean | undefined;
  readonly noSpeechThreshold?: number | undefined;
  readonly timeoutMs: number;
  readonly fetch?: typeof globalThis.fetch | undefined;
}

const Reply = z.object({ text: z.string() });

const normTerm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * Detects LLM-ASR prompt-echo hallucinations on short non-speech clips, where the model echoes
 * back the comma-separated vocabulary prompt verbatim (e.g. "Sway, workspace, Firefox, ...").
 */
export function isPromptEcho(text: string, prompt: string): boolean {
  const promptTerms = new Set(prompt.split(",").map(normTerm).filter(Boolean));
  if (promptTerms.size < 4) return false;
  const textTerms = text.split(",").map(normTerm).filter(Boolean);
  if (textTerms.length < 4) return false;
  const hits = textTerms.filter((t) => promptTerms.has(t)).length;
  return hits / textTerms.length >= 0.6;
}

/** Sends each utterance to a whisper.cpp `whisper-server` (its /inference endpoint). */
export class WhisperServerTranscriber implements Transcriber {
  readonly #options: WhisperServerOptions;

  constructor(options: WhisperServerOptions) {
    this.#options = options;
  }

  async warmup(signal?: AbortSignal): Promise<void> {
    await this.#hint("/warmup", signal);
  }

  async unload(signal?: AbortSignal): Promise<void> {
    await this.#hint("/unload", signal);
  }

  /** Memory hints only the Qwen3-ASR server knows; whisper-server answers 404, which is fine. */
  async #hint(path: string, signal?: AbortSignal): Promise<void> {
    const { url, timeoutMs, fetch: fetchImpl = globalThis.fetch } = this.#options;
    const timeout = AbortSignal.timeout(timeoutMs);
    await fetchImpl(new URL(path, url), {
      method: "POST",
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    }).catch(() => {});
  }

  async transcribe(
    audio: Float32Array,
    options?: AbortSignal | TranscribeOptions,
  ): Promise<string> {
    const signal = options instanceof AbortSignal ? options : options?.signal;
    const context = options instanceof AbortSignal ? undefined : options?.context;
    const {
      url,
      language,
      prompt: defaultPrompt,
      beamSize,
      suppressNonSpeech,
      noSpeechThreshold,
      timeoutMs,
      fetch: fetchImpl = globalThis.fetch,
    } = this.#options;
    const prompt = context ?? defaultPrompt;
    const wavBytes = new Uint8Array(encodeWav(audio, SAMPLE_RATE));
    const send = async (usePrompt: string | undefined): Promise<string> => {
      const form = new FormData();
      form.set("file", new Blob([wavBytes], { type: "audio/wav" }), "audio.wav");
      form.set("response_format", "json");
      form.set("temperature", "0.0");
      form.set("language", language);
      if (usePrompt) form.set("prompt", usePrompt);
      if (beamSize !== undefined) form.set("beam_size", String(beamSize));
      if (suppressNonSpeech) form.set("suppress_nst", "true");
      if (noSpeechThreshold !== undefined) form.set("no_speech_thold", String(noSpeechThreshold));
      const timeout = AbortSignal.timeout(timeoutMs);
      const response = await fetchImpl(new URL("/inference", url), {
        method: "POST",
        body: form,
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!response.ok) {
        throw new Error(`whisper-server returned ${response.status}: ${await response.text()}`);
      }
      return Reply.parse(await response.json()).text.trim();
    };
    const text = await send(prompt);
    if (prompt && isPromptEcho(text, prompt)) {
      // LLM-ASR models can autocomplete a prompt when speech starts like a prompt term: retry once
      // without the prompt so real commands aren't dropped while silence still resolves to empty.
      const fallback = await send(undefined);
      return isPromptEcho(fallback, prompt) ? "" : fallback;
    }
    return text;
  }
}
