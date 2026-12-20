/** What the daemon is doing, as shown on the bar. */

export const PHASES = [
  "off", // microphone closed
  "listening", // waiting for speech
  "hearing", // speech in progress
  "transcribing",
  "thinking", // resolving a command
  "acting",
  "confirming", // waiting for yes or no
  "error",
] as const;
export type Phase = (typeof PHASES)[number];

export interface Status {
  readonly phase: Phase;
  /** Short text for the bar: what was heard, done or asked. */
  readonly message?: string | undefined;
  readonly updatedAt: number;
}

/** The bar's colour groups, so a theme only names five colours. */
export type Tone = "off" | "listening" | "busy" | "acting" | "attention";

export const PHASE_TONE: Readonly<Record<Phase, Tone>> = {
  off: "off",
  listening: "listening",
  hearing: "busy",
  transcribing: "busy",
  thinking: "busy",
  acting: "acting",
  confirming: "attention",
  error: "attention",
};
