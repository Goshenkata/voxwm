/**
 * Compares whisper-server models and prompts on spoken commands full of technical words.
 * Each phrase is synthesized with espeak-ng and RHVoice, converted to 16 kHz mono and sent to every
 * server once per prompt. A phrase scores by how many of its key terms come back spelled right
 * (case, spaces and punctuation ignored, so "system CTL" counts as "systemctl").
 *
 *   node scripts/bench-stt.ts <label>=<url> ...      e.g. small=http://127.0.0.1:8178
 *
 * Prompts: "none", "settings" (whisper.prompt from your config) and "tech" (TECH_PROMPT below).
 * Key terms marked `held` are left out of TECH_PROMPT, to show how the prompt does on words it
 * doesn't list.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config/load.ts";

/** A candidate prompt: words you say, as Whisper should spell them. */
export const TECH_PROMPT =
  "Arch Linux, Sway, i3, Waybar, kitty, Alacritty, Firefox, Chromium, Neovim, nvim, VS Code, " +
  "JetBrains, Spotify, terminal, workspace, scratchpad, floating, fullscreen, pacman, yay, sudo, " +
  "systemctl, modprobe, uinput, ydotool, wtype, PipeWire, Ollama, Gemma, Whisper, GitHub, " +
  "git commit, npm, Node, TypeScript, Python, Docker, grep, ssh, localhost, nvidia-smi, YouTube, " +
  "Ctrl, Super, Shift, Enter.";

interface Term {
  /** Accepted spellings. */
  readonly any: readonly string[];
  /** Not in TECH_PROMPT. */
  readonly held?: boolean;
}

interface Phrase {
  /** What the voice says (spelled so the synthesizer pronounces it as a person would). */
  readonly say: string;
  readonly terms: readonly Term[];
}

const t = (...any: string[]): Term => ({ any });
const held = (...any: string[]): Term => ({ any, held: true });

const PHRASES: readonly Phrase[] = [
  {
    say: "switch to workspace four and open kitty",
    terms: [t("workspace4", "workspacefour"), t("kitty")],
  },
  { say: "focus the Chromium window", terms: [t("chromium")] },
  { say: "open Firefox and go to github dot com", terms: [t("firefox"), t("github")] },
  { say: "type sudo pacman dash S Y U and press enter", terms: [t("sudo"), t("pacman"), t("syu")] },
  { say: "type yay dash S visual studio code", terms: [t("yay")] },
  {
    say: "type system C T L dash dash user restart why dough tool",
    terms: [t("systemctl"), t("ydotool")],
  },
  { say: "move the way bar window to the scratchpad", terms: [t("waybar"), t("scratchpad")] },
  { say: "open en vim in a new terminal", terms: [t("nvim"), t("terminal")] },
  { say: "open neovim", terms: [t("neovim")] },
  { say: "type git commit dash m fix the parser", terms: [t("gitcommit")] },
  { say: "type npm run dev and press enter", terms: [t("npmrundev")] },
  {
    say: "go to localhost colon three thousand",
    terms: [t("localhost"), t("3000", "threethousand")],
  },
  { say: "search for hyper land versus sway", terms: [held("hyprland"), t("sway")] },
  { say: "type ollama pull gemma four", terms: [t("ollama"), t("gemma")] },
  { say: "close the Spotify window", terms: [t("spotify")] },
  { say: "make the alacritty window floating", terms: [t("alacritty"), t("floating")] },
  { say: "open the Arch wiki page for pipe wire", terms: [t("archwiki"), t("pipewire")] },
  { say: "type journal C T L dash F", terms: [held("journalctl")] },
  { say: "type docker compose up", terms: [t("docker"), held("dockercompose")] },
  { say: "press super shift Q", terms: [t("super"), t("shift")] },
  { say: "type cube control get pods", terms: [held("kubectl")] },
  { say: "type grep dash R to do in source", terms: [t("grep")] },
  { say: "open the jet brains toolbox", terms: [t("jetbrains")] },
  { say: "type C H mod plus X script dot S H", terms: [held("chmod")] },
  { say: "switch to the YouTube tab", terms: [t("youtube")] },
  { say: "open nautilus", terms: [held("nautilus")] },
  { say: "type nvidia S M I", terms: [t("nvidiasmi")] },
  { say: "create a new TypeScript file", terms: [t("typescript")] },
  { say: "type cargo build dash dash release", terms: [held("cargobuild")] },
  { say: "type sudo mod probe you input", terms: [t("modprobe"), t("uinput")] },
];

const VOICES = {
  espeak: (text: string, out: string) =>
    execFileSync("espeak-ng", ["-v", "en-us", "-s", "160", "-w", out, text]),
  rhvoice: (text: string, out: string) =>
    execFileSync("RHVoice-test", ["-p", "slt", "-o", out], { input: text }),
} as const;

const squash = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");
const hit = (transcript: string, term: Term) =>
  term.any.some((spelling) => squash(transcript).includes(squash(spelling)));

async function transcribe(url: string, wav: Buffer, prompt: string): Promise<[string, number]> {
  const form = new FormData();
  form.set("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "audio.wav");
  form.set("response_format", "json");
  form.set("temperature", "0.0");
  form.set("language", "en");
  if (prompt) form.set("prompt", prompt);
  const started = performance.now();
  const response = await fetch(new URL("/inference", url), { method: "POST", body: form });
  const ms = performance.now() - started;
  if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`);
  const { text } = (await response.json()) as { text: string };
  return [text.trim(), ms];
}

const servers = process.argv.slice(2).map((arg) => {
  const [label, url] = arg.split("=");
  if (!label || !url) throw new Error(`expected <label>=<url>, got ${arg}`);
  return { label, url };
});
if (servers.length === 0) throw new Error("usage: node scripts/bench-stt.ts <label>=<url> ...");

const config = await loadConfig();
const prompts = { none: "", settings: config.whisper.prompt ?? "", tech: TECH_PROMPT };

const dir = mkdtempSync(join(tmpdir(), "voxwm-bench-stt-"));
const clips: { phrase: Phrase; voice: string; wav: Buffer }[] = [];
try {
  for (const phrase of PHRASES) {
    for (const [voice, speak] of Object.entries(VOICES)) {
      const raw = join(dir, "raw.wav");
      const wav = join(dir, "16k.wav");
      speak(phrase.say, raw);
      execFileSync("ffmpeg", ["-v", "error", "-y", "-i", raw, "-ac", "1", "-ar", "16000", wav]);
      clips.push({ phrase, voice, wav: readFileSync(wav) });
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const misses: string[] = [];
const rows: Record<string, string | number>[] = [];
for (const server of servers) {
  await transcribe(server.url, clips[0]?.wav ?? Buffer.alloc(0), ""); // warm up
  for (const [promptName, prompt] of Object.entries(prompts)) {
    let found = 0;
    let total = 0;
    let heldFound = 0;
    let heldTotal = 0;
    let perfect = 0;
    const times: number[] = [];
    for (const { phrase, voice, wav } of clips) {
      const [text, ms] = await transcribe(server.url, wav, prompt);
      times.push(ms);
      const missed = phrase.terms.filter((term) => !hit(text, term));
      if (missed.length === 0) perfect++;
      for (const term of phrase.terms) {
        const ok = !missed.includes(term);
        total++;
        found += ok ? 1 : 0;
        if (term.held) {
          heldTotal++;
          heldFound += ok ? 1 : 0;
        }
      }
      if (missed.length)
        misses.push(
          `${server.label}/${promptName}/${voice}: "${text}" (missed ${missed.map((m) => m.any[0]).join(", ")})`,
        );
    }
    times.sort((a, b) => a - b);
    rows.push({
      model: server.label,
      prompt: promptName,
      "terms right": `${found}/${total}`,
      "not in tech prompt": `${heldFound}/${heldTotal}`,
      "phrases perfect": `${perfect}/${clips.length}`,
      "median ms": Math.round(times[Math.floor(times.length / 2)] ?? 0),
    });
  }
}
console.table(rows);
if (process.env.SHOW_MISSES) console.log(misses.join("\n"));
