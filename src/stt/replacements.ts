/**
 * Post-transcription word/phrase replacements for recurring STT mishearings
 * (e.g. "code code" -> "Claude Code", "quad code" -> "Claude Code").
 */
import type { TranscribeOptions, Transcriber } from "./types.ts";

interface CompiledRule {
  readonly pattern: RegExp;
  readonly replacement: string;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileRules(replacements: Readonly<Record<string, string>>): CompiledRule[] {
  return Object.entries(replacements)
    .filter(([from]) => from.trim().length > 0)
    .sort(([a], [b]) => b.length - a.length)
    .map(([from, replacement]) => {
      // Allow flexible whitespace, hyphens, or commas between words in multi-word patterns.
      const tokens = from
        .trim()
        .split(/[\s-]+/)
        .map(escapeRegex);
      const body = tokens.join("[\\s,-]+");
      const startWord = /^\w/.test(from.trim()) ? "\\b" : "";
      const endWord = /\w$/.test(from.trim()) ? "\\b" : "";
      return {
        pattern: new RegExp(`${startWord}${body}${endWord}`, "gi"),
        replacement,
      };
    });
}

/** Applies configured case-insensitive phrase replacements to a raw transcript. */
export function applyTranscriptReplacements(
  text: string,
  replacements: Readonly<Record<string, string>>,
): string {
  const rules = compileRules(replacements);
  if (rules.length === 0 || !text) return text;
  let result = text;
  for (const rule of rules) {
    result = result.replace(rule.pattern, rule.replacement);
  }
  return result;
}

/** Decorator that normalizes recurring STT mishearings right after transcription. */
export class ReplacingTranscriber implements Transcriber {
  readonly #inner: Transcriber;
  readonly #rules: readonly CompiledRule[];

  constructor(inner: Transcriber, replacements: Readonly<Record<string, string>>) {
    this.#inner = inner;
    this.#rules = compileRules(replacements);
  }

  async warmup(signal?: AbortSignal): Promise<void> {
    await this.#inner.warmup?.(signal);
  }

  async unload(signal?: AbortSignal): Promise<void> {
    await this.#inner.unload?.(signal);
  }

  async transcribe(
    audio: Float32Array,
    options?: AbortSignal | TranscribeOptions,
  ): Promise<string> {
    const raw = await this.#inner.transcribe(audio, options);
    if (this.#rules.length === 0 || !raw) return raw;
    let result = raw;
    for (const rule of this.#rules) {
      result = result.replace(rule.pattern, rule.replacement);
    }
    return result;
  }
}
