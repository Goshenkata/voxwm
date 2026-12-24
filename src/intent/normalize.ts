import type { Utterance } from "./types.ts";

const FILLERS = /\b(?:um+|uh+|uhm+|erm+|er|ah+|eh|hmm+|mhm|mm+)\b/g;
const LEADING =
  /^(?:(?:hey|ok|okay|so|and|now|please|can you|could you|would you|will you|i want you to|i want to|let's|lets)\s+)+/;
const TRAILING = /\s+(?:please|for me|thanks|thank you|now)$/;

/** Lowercase words only: "Um, could you go to Workspace 3, please?" → "go to workspace 3". */
export function normalizeText(raw: string): string {
  let text = raw
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/(?<=\w)-(?=\w)/g, " ")
    .replace(/[^a-z0-9+' ]+/g, " ")
    .replace(FILLERS, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Strip politeness only when words remain, so a bare "okay" still means yes.
  const withoutLead = text.replace(LEADING, "");
  if (withoutLead) text = withoutLead;
  const withoutTrail = text.replace(TRAILING, "");
  if (withoutTrail) text = withoutTrail;
  return text.trim();
}

/**
 * A command word ("computer", "jarvis") at the start marks the utterance as addressed to voxwm
 * and is removed: "Hey Jarvis, go to workspace 2." → "go to workspace 2".
 */
export function toUtterance(raw: string, commandWords: readonly string[] = []): Utterance {
  const text = normalizeText(raw);
  const words = commandWords
    .map((w) => w.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .filter(Boolean);
  if (words.length) {
    const start = new RegExp(`^\\W*(?:(?:hey|ok|okay)\\W+)?(?:${words.join("|")})(?!\\w)\\W*`, "i");
    const rest = raw.trim().replace(start, "");
    if (rest !== raw.trim()) return { raw: rest, text: normalizeText(rest), addressed: true };
  }
  return { raw: raw.trim(), text };
}

/** Whisper's usual output for silence, music or noise. */
const NOISE = [
  /^\s*[[(].*[\])]\s*$/, // [BLANK_AUDIO], (music), [typing]
  /^(?:you|thank you|thanks|thanks for watching|bye)$/,
  /^$/,
];

export function isNoise(utterance: Utterance): boolean {
  return NOISE.some((pattern) => pattern.test(utterance.raw) || pattern.test(utterance.text));
}

const NUMBER_WORDS: Readonly<Record<string, number>> = {
  zero: 0,
  one: 1,
  won: 1,
  two: 2,
  to: 2,
  too: 2,
  three: 3,
  free: 3, // Whisper's usual mishearings of a lone "three" and "eight"
  tree: 3,
  four: 4,
  for: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  ate: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
};

/** "3", "three" or "too" (Whisper's spelling of a lone "two") → a number. */
export function parseNumber(word: string): number | undefined {
  const w = word.trim().toLowerCase();
  if (/^\d{1,2}$/.test(w)) return Number(w);
  return NUMBER_WORDS[w];
}
