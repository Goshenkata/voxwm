/**
 * Renders the status for status bars. `voxwm status --follow --format <name>` prints one line per
 * change, which polybar (`tail = true`) and waybar (`return-type: json`) both read.
 */
import { PHASE_TONE, type Phase, type Status, type Tone } from "./status.ts";

export type Colors = Readonly<Record<Tone, string>>;

/** Font Awesome microphone glyphs (polybar and waybar here already load Font Awesome). */
const ICON_MIC = "\uf130";
const ICON_MIC_OFF = "\uf131";

const LABEL: Readonly<Record<Phase, string>> = {
  off: "off",
  listening: "listening",
  hearing: "hearing",
  transcribing: "transcribing",
  thinking: "thinking",
  acting: "acting",
  confirming: "confirm?",
  error: "error",
};

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function icon(status: Status | undefined): string {
  return status && status.phase !== "off" ? ICON_MIC : ICON_MIC_OFF;
}

function tone(status: Status | undefined): Tone {
  return status ? PHASE_TONE[status.phase] : "off";
}

function text(status: Status | undefined): string {
  if (!status) return "voxwm not running";
  return status.message ? `${LABEL[status.phase]}: ${status.message}` : LABEL[status.phase];
}

const escapePango = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/'/g, "&#39;");

/** Polybar markup; "%" is doubled because polybar treats it as a format tag. */
const escapePolybar = (s: string) => s.replace(/%/g, "%%");

export type Formatter = (status: Status | undefined, colors: Colors) => string;

export const FORMATTERS = {
  polybar: (status, colors) => {
    const mic = `%{F${colors[tone(status)]}}${icon(status)}%{F-}`;
    const message = status?.message ? ` ${escapePolybar(truncate(status.message, 40))}` : "";
    return mic + message;
  },
  waybar: (status, colors) => {
    const message = status?.message ? ` ${escapePango(truncate(status.message, 40))}` : "";
    return JSON.stringify({
      text: `<span color='${colors[tone(status)]}'>${icon(status)}</span>${message}`,
      tooltip: text(status),
      class: status?.phase ?? "stopped",
    });
  },
  json: (status) => JSON.stringify(status ?? { phase: "stopped" }),
  plain: (status) => text(status),
} as const satisfies Record<string, Formatter>;

export type FormatName = keyof typeof FORMATTERS;
export const FORMAT_NAMES = Object.keys(FORMATTERS) as FormatName[];
