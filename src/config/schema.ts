/**
 * The settings file, ~/.config/voxwm/config.yaml. Servers and models have no defaults in code: they
 * come from the file (first run copies config.example.yaml there). Tuning values have defaults.
 */

import { z } from "zod";
import { parseCombo } from "../actions/keys.ts";
import { StepListSchema } from "../actions/schema.ts";

const Url = z.url({ protocol: /^https?$/ });
const Millis = z.number().int().positive();

const ModelEndpoint = z.object({
  /** Defaults to ollama.url. */
  url: Url.optional(),
  model: z.string().min(1),
  /** Sent as Ollama's `think`; leave unset for models without a thinking mode. */
  think: z.boolean().optional(),
  /** Context window in tokens (Ollama's num_ctx). Smaller fits more of the model on the GPU. */
  num_ctx: z.number().int().min(1024).optional(),
  timeout_ms: Millis.default(30_000),
});

const EmbeddingSettings = z
  .object({
    url: z.string().url().optional(),
    model: z.string().min(1),
    min_similarity: z.number().min(-1).max(1).default(0.2),
    min_margin: z.number().min(0).max(1).default(0.05),
    timeout_ms: Millis.default(5_000),
  })
  .strict();

const Combo = z
  .string()
  .min(1)
  .refine((text) => parseCombo(text) !== undefined, "not a key or key combo");

/** One chat app's own dictation: which windows, and which keys start, send and cancel it. */
const VoiceTargetSetting = z
  .object({
    name: z.string().min(1),
    /** Window app ids or X11 classes ("com.anthropic.Claude"). */
    apps: z.array(z.string().min(1)).optional(),
    /** Programs running in a terminal ("claude"; needs a terminal integration, such as kitty's). */
    terminal_programs: z.array(z.string().min(1)).optional(),
    /** Held down while you speak (push-to-talk)… (neither: voxwm just stays quiet there) */
    hold: Combo.optional(),
    /** …or pressed once when you start and once when you stop. */
    toggle: Combo.optional(),
    /** Pressed after recording stops, e.g. Return if the app doesn't send by itself. */
    after: z.array(Combo).default([]),
    /** Optional wait (ms) between stopping recording and pressing `after` keys. */
    after_delay_ms: z.number().int().min(0).optional(),
    /** Pressed to throw the recording away when it was a command for voxwm. */
    cancel: z.array(Combo).default(["Escape"]),
    /** For toggle triggers: stop recording first, then press `cancel` keys. */
    cancel_after_stop: z.boolean().optional(),
    /** Optional wait (ms) between stopping recording and pressing `cancel` keys. */
    cancel_delay_ms: z.number().int().min(0).optional(),
  })
  .strict()
  .refine((t) => !(t.hold && t.toggle), "set hold or toggle, not both")
  .refine(
    (t) => Boolean(t.apps?.length || t.terminal_programs?.length),
    "set apps or terminal_programs",
  );

export const ConfigSchema = z.object({
  audio: z
    .object({
      /** PipeWire source to record from; empty for the default microphone (or echo_cancel). */
      target: z.string().optional(),
      /** PipeWire WebRTC echo cancellation: subtracts speaker playback from the mic. */
      echo_cancel: z
        .object({
          enabled: z.boolean().default(true),
          /** PipeWire node.name created by `voxwm audio install-aec`. */
          source: z.string().min(1).default("voxwm_echo_cancel_source"),
        })
        .strict()
        .prefault({}),
      /** Optional ring-buffer clip recorder for benchmarking STT models on real speech. */
      save_clips: z
        .object({
          enabled: z.boolean().default(false),
          /** Directory for WAV + JSON clips. Defaults to a private folder in `/tmp` (tmpfs/RAM). */
          dir: z.string().min(1).optional(),
          /** Maximum number of recent clips kept before the oldest are pruned. */
          max_clips: z.number().int().min(1).max(1000).default(50),
        })
        .strict()
        .prefault({}),
    })
    .strict()
    .prefault({}),

  vad: z
    .object({
      model: z.string().min(1),
      threshold: z.number().min(0).max(1).default(0.5),
      /** Speech must last this long to count, so clicks and coughs are ignored. */
      min_speech_ms: Millis.default(200),
      /** Silence that ends a desktop command. Raise it if pauses cut you off mid-sentence. */
      min_silence_ms: Millis.default(550),
      pre_roll_ms: Millis.default(300),
      post_roll_ms: Millis.default(150),
      max_utterance_ms: Millis.default(15_000),
      /** Optional minimum frame RMS (0..1); quieter frames count as silence (0 = off). */
      min_rms: z.number().min(0).max(1).default(0),
      /** Speech that never gets this loud (0..1) is dropped before transcribing (0 = off). */
      min_peak_rms: z.number().min(0).max(1).default(0.015),
    })
    .strict(),

  whisper: z
    .object({
      url: Url,
      language: z.string().default("en"),
      /** Context hint for spelling and style (recent-context text, max ~224 tokens). */
      prompt: z.string().optional(),
      /** Beam search width sent as `beam_size` (unset or 1 = greedy). */
      beam_size: z.number().int().min(1).max(20).optional(),
      /** Suppress non-speech tokens (hallucinated noises/captions), sent as `suppress_nst=true`. */
      suppress_non_speech: z.boolean().default(false),
      /** Threshold for treating a segment as silence (`no_speech_thold`, 0..1). */
      no_speech_threshold: z.number().min(0).max(1).optional(),
      /** Automatically append installed apps, open windows, and active sessions to the STT prompt. */
      auto_context: z
        .object({
          enabled: z.boolean().default(true),
          max_chars: z.number().int().min(100).max(2000).default(320),
          max_apps: z.number().int().min(0).max(100).default(8),
          max_sessions: z.number().int().min(0).max(30).default(8),
          /** Frequent shell-history commands included when a terminal is focused (0 disables). */
          max_commands: z.number().int().min(0).max(30).default(12),
        })
        .strict()
        .prefault({}),
      /** Case-insensitive word/phrase replacements applied after transcription (e.g. "code code": "Claude Code"). */
      replacements: z.record(z.string().min(1), z.string()).default({}),
      timeout_ms: Millis.default(30_000),
    })
    .strict(),

  /** When the speech, planner, vision and embedding models use GPU memory. */
  models: z
    .object({
      /** Load the speech and planner models when voxwm is turned on, not at the first command. */
      preload: z.boolean().default(true),
      /** Free their memory once voxwm has been off this long (0 = at once). */
      unload_after_off_ms: z.number().int().min(0).max(86_400_000).default(180_000),
    })
    .strict()
    .prefault({}),

  ollama: z
    .object({
      url: Url,
      keep_alive: z.string().default("30m"),
    })
    .strict(),

  planner: ModelEndpoint.extend({
    enabled: z.boolean().default(true),
    /**
     * When to attach a monitor screenshot to planner calls (requires vision.enabled):
     * "always" (every planner round), "on_demand" (after `look` or failed steps), or "off".
     */
    vision: z
      .union([
        z.enum(["always", "on_demand", "off"]),
        z.boolean().transform((v): "always" | "off" => (v ? "always" : "off")),
      ])
      .default("on_demand"),
  }).strict(),

  vision: ModelEndpoint.extend({
    enabled: z.boolean().default(true),
  }).strict(),

  /** The voxwm browser extension (tabs) and Chromium page control. Left out: off. */
  browser: z
    .object({
      enabled: z.boolean().default(true),
      /** Fuse.js threshold for tab titles: 0 exact … 1 anything. */
      fuzzy_threshold: z.number().min(0).max(1).default(0.4),
      /** Embedding model for tabs the fuzzy match misses ("my email" → Gmail). Left out: off. */
      embedding: EmbeddingSettings.optional(),
      /** Chromium's remote debugging address, for clicking page elements by name. Left out: off. */
      cdp_url: z.string().url().optional(),
      /** The media action's keys for players without a media session handler (YouTube's own). */
      media: z
        .object({
          next_key: Combo.default("shift+n"),
          previous_key: Combo.default("shift+p"),
          /**
           * The player's play/pause key (YouTube's k). A real key press counts as the user's own, so
           * it starts media when the browser blocks a script's play() (Firefox's autoplay policy).
           */
          play_key: Combo.default("k"),
        })
        .strict()
        .prefault({}),
      /** Extra or overridden spoken site names → URLs (merged over built-in common sites). */
      sites: z.record(z.string().min(1), z.string().min(1)).default({}),
    })
    .strict()
    .prefault({ enabled: false }),

  /** What the planner is told about each kind of window (`voxwm view` shows it). */
  integrations: z
    .object({
      browser: z
        .object({
          tabs_per_window: z.number().int().min(0).default(12),
          /** Buttons and links of the focused page. */
          page_items: z.number().int().min(0).default(60),
        })
        .strict()
        .prefault({}),
      /** kitty through its remote control: kitty.conf needs allow_remote_control and listen_on. */
      kitty: z
        .object({
          enabled: z.boolean().default(true),
          /** Glob of kitty's remote-control sockets; environment variables expand. */
          // biome-ignore lint/suspicious/noTemplateCurlyInString: expanded later, like a shell would
          sockets: z.string().default("${XDG_RUNTIME_DIR}/kitty-*"),
          /** Last lines of output under the focused terminal, and under the others. */
          output_lines: z.number().int().min(0).default(10),
          other_output_lines: z.number().int().min(0).default(3),
          /** Frequent shell-history commands listed under the focused terminal (0 disables). */
          history_commands: z.number().int().min(0).max(40).default(15),
        })
        .strict()
        .prefault({}),
      /** VS Code through the companion extension (`voxwm vscode install`). */
      vscode: z
        .object({
          enabled: z.boolean().default(true),
          /** Glob of the extension's sockets, one per window; environment variables expand. */
          // biome-ignore lint/suspicious/noTemplateCurlyInString: expanded later, like a shell would
          sockets: z.string().default("${XDG_RUNTIME_DIR}/voxwm-vscode-*.sock"),
          /** Window app ids that are VS Code (or a fork). */
          apps: z
            .array(z.string().min(1))
            .default(["com.microsoft.VSCode", "code-oss", "code", "vscodium"]),
          /** Open editors listed under a window in the planner's view. */
          editors_in_view: z.number().int().min(0).default(8),
          /** Fuse.js threshold for spoken file names: 0 exact … 1 anything. */
          fuzzy_threshold: z.number().min(0).max(1).default(0.35),
          /** The Claude Code panel's own dictation (Ctrl+D in its page). */
          claude_voice: z
            .object({
              /** off | chat_tab (the panel is the active editor tab) | always (focus it on speech). */
              mode: z.enum(["off", "chat_tab", "always"]).default("chat_tab"),
              /** Command that focuses the chat's input first. */
              focus_command: z.string().min(1).default("claude-vscode.focus"),
              /** Parts of the chat webview's view type that identify it. */
              view_types: z.array(z.string().min(1)).default(["claudeVSCodePanel"]),
              toggle: Combo.default("ctrl+d"),
              after: z.array(Combo).default(["Return"]),
              cancel: z.array(Combo).default(["Escape"]),
              focus_delay_ms: z.number().int().min(0).default(300),
            })
            .strict()
            .prefault({}),
        })
        .strict()
        .prefault({}),
      /** Open agent sessions and conversations (Claude Code, Claude Desktop, and future providers). */
      sessions: z
        .object({
          enabled: z.boolean().default(true),
          /** Fuse.js threshold for session titles: 0 exact … 1 anything. */
          fuzzy_threshold: z.number().min(0).max(1).default(0.4),
          /** Maximum sessions listed per provider in the planner's view. */
          per_provider: z.number().int().min(0).default(12),
          /** Embedding model for descriptions sharing no words with the title; defaults to browser.embedding. */
          embedding: EmbeddingSettings.optional(),
          claude_code: z
            .object({
              enabled: z.boolean().default(true),
              /** Folder holding Claude Code's `<pid>.json` session files; `~` expands. */
              dir: z.string().min(1).default("~/.claude/sessions"),
            })
            .strict()
            .prefault({}),
          claude_desktop: z
            .object({
              enabled: z.boolean().default(true),
              /** Folder holding Claude's `<pid>.json` live session files; `~` expands. */
              dir: z.string().min(1).default("~/.claude/sessions"),
              /** Folder holding Claude Desktop's `os-entry-points.json` and `claude-code-sessions/`; `~` expands. */
              config_dir: z.string().min(1).default("~/.config/Claude"),
              /** Maximum sessions listed under Claude Desktop (running first, then recent). */
              limit: z.number().int().min(1).default(8),
              /** Command invoked with the `claude://code/continue` deep link. */
              command: z.string().min(1).default("claude-desktop"),
            })
            .strict()
            .prefault({}),
          gemini_cli: z
            .object({
              enabled: z.boolean().default(true),
              /** Folder holding Gemini CLI's `projects.json` and `tmp/<slug>/chats/`; `~` expands. */
              dir: z.string().min(1).default("~/.gemini"),
            })
            .strict()
            .prefault({}),
          agy: z
            .object({
              enabled: z.boolean().default(true),
              /** Folder holding agy's `conversation_summaries.db` and `presence/`; `~` expands. */
              dir: z.string().min(1).default("~/.gemini/antigravity-cli"),
            })
            .strict()
            .prefault({}),
          antigravity_desktop: z
            .object({
              enabled: z.boolean().default(true),
              /** Folder holding Antigravity Desktop's `conversation_summaries.db` and `annotations/`; `~` expands. */
              dir: z.string().min(1).default("~/.gemini/antigravity"),
              /** Folder holding Antigravity project definitions (`<project_id>.json`); `~` expands. */
              projects_dir: z.string().min(1).default("~/.gemini/config/projects"),
              /** Window app ids or X11 classes for Antigravity Desktop. */
              apps: z.array(z.string().min(1)).default(["antigravity-app", "antigravity"]),
              /** Maximum recent conversations listed from SQLite. */
              limit: z.number().int().min(1).default(8),
              /** Shortcut that opens Antigravity's conversation picker. */
              picker_key: Combo.default("ctrl+k"),
              /** Wait (ms) after focusing the window before opening the picker. */
              focus_delay_ms: z.number().int().min(0).default(100),
              /** Wait (ms) after opening the picker before typing the conversation title. */
              picker_delay_ms: z.number().int().min(0).default(400),
              /** Wait (ms) after typing the title before pressing Return. */
              picker_submit_delay_ms: z.number().int().min(0).default(450),
              /** Longest wait (ms) to verify the Antigravity window title switched (0 disables check). */
              verify_timeout_ms: z.number().int().min(0).default(1_500),
            })
            .strict()
            .prefault({}),
        })
        .strict()
        .prefault({}),
    })
    .strict()
    .prefault({}),

  /**
   * Chat windows with their own voice input. While one is focused, voxwm starts its dictation
   * when you start talking and stops it when you stop; the app records and transcribes. Start
   * with the command word to give voxwm a command there instead.
   */
  dictation: z
    .object({
      /** One word or several; spell out common mishearings ("charvis") as extra words. */
      command_word: z
        .union([
          z
            .string()
            .min(1)
            .transform((w) => [w]),
          z.array(z.string().min(1)).min(1),
        ])
        .default(["computer", "jarvis", "charvis"]),
      /** Pause that ends speech in a chat window (the app transcribes, so pauses can be longer). */
      pause_ms: Millis.default(2_000),
      /** Longest speech handed to an app in one go. */
      max_ms: Millis.default(120_000),
      targets: z.array(VoiceTargetSetting).default([
        {
          // Tap mode with a modifier combo starts recording on the first press (no warm-up).
          name: "Claude Code",
          terminal_programs: ["claude"],
          toggle: "alt+k",
          after: [],
          cancel: ["Escape"],
        },
        // The composer's dictation toggle (its "toggle_dictation" shortcut, mod+d).
        {
          name: "Claude Desktop",
          apps: ["com.anthropic.Claude"],
          toggle: "ctrl+d",
          // Its dictation only fills in the message box; Enter sends it.
          after: ["Return"],
          cancel: ["Escape"],
        },
        // Antigravity CLI (`agy`): F5 toggles built-in dictation; wait for "Finishing up..." before Return submits.
        {
          name: "Antigravity CLI",
          terminal_programs: ["agy"],
          toggle: "F5",
          after: ["Return"],
          after_delay_ms: 1_000,
          cancel: ["Escape"],
        },
        // Antigravity Desktop: Ctrl+M toggles streaming dictation; Return awaits finalization and sends.
        // Escape doesn't cancel or revert dictation, so stop with Ctrl+M, wait for finalization,
        // and clear the composer box with Ctrl+A + BackSpace.
        {
          name: "Antigravity",
          apps: ["antigravity-app", "antigravity"],
          toggle: "ctrl+m",
          after: ["Return"],
          cancel_after_stop: true,
          cancel_delay_ms: 600,
          cancel: ["ctrl+a", "BackSpace"],
        },
      ]),
    })
    .strict()
    .prefault({}),

  safety: z
    .object({
      /** "risky": ask before a planned Enter, destructive shortcut or click. */
      confirm: z.enum(["risky", "never"]).default("risky"),
      confirm_timeout_ms: Millis.default(10_000),
      /** Window classes treated as terminals, where Enter runs a command. */
      terminals: z
        .array(z.string())
        .default([
          "alacritty",
          "kitty",
          "foot",
          "xterm",
          "urxvt",
          "st",
          "wezterm",
          "ghostty",
          "konsole",
          "gnome-terminal",
          "terminator",
          "xfce4-terminal",
        ]),
    })
    .strict()
    .prefault({}),

  /** Names you say → a desktop entry id ("firefox.desktop") or a command (["alacritty"]). */
  apps: z.record(z.string(), z.union([z.string(), z.array(z.string()).min(1)])).default({}),

  /** Exact phrases with fixed steps; checked before the built-in commands. */
  macros: z
    .array(z.object({ phrase: z.string().min(1), steps: StepListSchema.min(1) }).strict())
    .default([]),

  /** Multi-step requests: the planner looks, acts and checks in rounds until the goal is met. */
  agent: z
    .object({
      /** Most planner rounds for one request (each: look, plan, act). */
      max_rounds: z.number().int().min(1).max(30).default(6),
      /** Most time one request may take before voxwm gives up and says what's left. */
      time_budget_ms: Millis.default(30_000),
      /** Rounds of history (steps, checks, failures) the planner is shown. */
      history_rounds: z.number().int().min(1).max(10).default(4),
      /** How long an unfinished request is kept for "keep going". */
      resume_ms: Millis.default(120_000),
      /** Recent completed/failed turns shown to the planner for vague follow-ups (0 disables). */
      memory_turns: z.number().int().min(0).max(20).default(5),
      /** How long each recent turn stays in short-term memory. */
      memory_ttl_ms: Millis.default(180_000),
      /** Commands spoken while busy that wait to run next in FIFO order (0 disables queueing). */
      queue_size: z.number().int().min(0).max(10).default(1),
      /** Drop a queued command if it waited longer than this before its turn (avoids stale actions). */
      queue_ttl_ms: Millis.default(8_000),
      /** A fixed command interrupts a request that has been running this long. */
      interrupt_after_ms: Millis.default(5_000),
      /** How long the start of a cut-off command ("go to") waits for the rest. */
      cut_off_ms: Millis.default(4_000),
    })
    .strict()
    .prefault({}),

  ui: z
    .object({
      notify: z.boolean().default(true),
      /** How long desktop notifications stay on screen before auto-dismissing (ms). */
      notify_timeout_ms: Millis.default(1_500),
      /** How long the bar shows what was heard or done. */
      message_ms: Millis.default(4_000),
      /** Start listening as soon as the daemon starts. */
      listen_on_start: z.boolean().default(false),
      colors: z
        .object({
          off: z.string().default("#7c6f64"),
          listening: z.string().default("#b8bb26"),
          busy: z.string().default("#fabd2f"),
          acting: z.string().default("#fe8019"),
          attention: z.string().default("#fb4934"),
        })
        .prefault({}),
    })
    .strict()
    .prefault({}),

  log: z
    .object({
      level: z.enum(["trace", "debug", "info", "warn", "error"]).default("info"),
      /** Optional log file. When `journal` is false, defaults to $XDG_STATE_HOME/voxwm/daemon.log. */
      file: z.string().optional(),
      /** Write to systemd-journald via systemd-cat (`journalctl --user -t voxwm`). */
      journal: z.boolean().default(true),
      /** Syslog identifier used in journald (`journalctl --user -t <identifier>`). */
      journal_identifier: z.string().min(1).default("voxwm"),
    })
    .strict()
    .prefault({}),
});

export type Config = z.infer<typeof ConfigSchema>;
export type ModelSettings = z.infer<typeof ModelEndpoint> & { url: string };
