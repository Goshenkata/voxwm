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
    const form = new FormData();
    form.set(
      "file",
      new Blob([new Uint8Array(encodeWav(audio, SAMPLE_RATE))], { type: "audio/wav" }),
      "audio.wav",
    );
    form.set("response_format", "json");
    form.set("temperature", "0.0");
    form.set("language", language);
    if (prompt) form.set("prompt", prompt);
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
    const text = Reply.parse(await response.json()).text.trim();
    return prompt && isPromptEcho(text, prompt) ? "" : text;
  }
}
