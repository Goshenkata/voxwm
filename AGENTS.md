# voxwm: notes for coding agents

Read this first. It's what an agent needs to pick up work on voxwm without the conversation history it was built in. `README.md` covers usage and setup. The current work in progress and its plan are in `.work/HANDOFF.md`, which is local and not committed.

## What voxwm is

A local voice-control daemon for i3 and Sway. Everything runs on the machine.

- **Pipeline:** PipeWire mic → Silero voice detection (`src/audio/`) → whisper.cpp `whisper-server` speech-to-text (`src/stt/`) → intent. Intent tries cheap regex rules first (`src/intent/rules.ts`, ~0.1 s), then falls back to a local Ollama planner (`src/intent/planner.ts`, gemma4:e4b) → typed actions (`src/actions/schema.ts` + `handlers.ts`) → the window manager and input tools (`src/desktop/`).
- **The planner's input** is a text "desktop view" (`voxwm view` prints it): system facts, workspaces and windows, and under each window what its integration knows (`src/integrations/`: browser tabs and page items, kitty terminal output, agent sessions).
- **Chat apps with their own voice input** (Claude Code, Claude Desktop) are voice targets (`src/integrations/dictation.ts`). When you start talking in one, voxwm presses the app's own dictation key, presses it again when you stop, then the `after` keys (e.g. Return). voxwm never types the dictation itself. Speech starting with "computer" is a desktop command instead, and the dictation is cancelled.
- **Control:** a waybar widget plus a toggle key (`$mod+c`). The daemon has a Unix socket (`src/ipc/`), and the CLI commands (`voxwm on|off|toggle|status|run|plan|view|windows|doctor|…`) are in `src/main.ts`.

## Architecture rules (the owner cares about these)

- **Interfaces:** code depends on interfaces. Concrete classes are picked only in `src/daemon/compose.ts`, the composition root.
- **i3 and Sway** differ only inside the desktop backends (`src/desktop/`). No `if sway … else i3` anywhere else.
- **Settings:** everything configurable lives in YAML (`~/.config/voxwm/config.yaml`), validated by zod in `src/config/schema.ts` with defaults, and documented in `config.example.yaml`. No hardcoded models, endpoints, paths or keys. Each integration has an `enabled` switch.
- **Dependencies:** established, well-known ones only (zod, pino, commander, yaml, onnxruntime-node, playwright-core, fuse.js). Not zero-dependency, but nothing obscure. Prefer Node built-ins (`node:sqlite`, `node:fs`) for reading app data.
- **Adding an action:** add its zod schema to `schema.ts`, list it in `StepSchema`, and add a handler in `handlers.ts`; the compiler enforces the handler. Matching spoken names to things (tabs, sessions) goes through the generic matcher in `src/util/match.ts`: fuse.js fuzzy first, then EmbeddingGemma similarity via Ollama.
- **Snappy:** no confirmation prompts. The owner asked for actions to just happen. Prefer a rule over the planner when the command is unambiguous.
- **Reading other apps' files:** read-only, validated with zod. Never read credential/token/cookie files, `*.key` files, or conversation message contents. Titles, ids, folders and status only.

## Commands

- `npm run -s check`: tsc plus Biome lint. `npx biome check --write .` formats.
- `npx vitest run`: unit tests. Integration speech tests: `npm run -s test:integration` (needs whisper-server and RHVoice/espeak-ng).
- `voxwm doctor`: checks tools, servers and models.
- `voxwm plan "<text>"` shows a plan without running it; `voxwm run "<text>"` runs it through the daemon; `voxwm view` prints the planner's view.
- `~/.local/bin/voxwm` is a symlink to this checkout's `src/main.ts` (Node 26 runs .ts directly). A second daemon for testing: `VOXWM_SOCKET=$XDG_RUNTIME_DIR/voxwm-test.sock node src/main.ts daemon`. It starts off and doesn't listen until turned on.

## The owner's machine

- **Desktop:** Arch Linux, Sway (i3 also installed and supported), single 1920x1200 screen. Terminal is kitty with remote control (`allow_remote_control socket-only`, `listen_on unix:${XDG_RUNTIME_DIR}/kitty`); sockets are `$XDG_RUNTIME_DIR/kitty-<pid>`.
- **Input tools:** wtype for typing, ydotool (user service with a retry override) for holding keys and scrolling, grim for screenshots.
- **Speech:** `whisper-server` runs as a systemd user service on port 8178 with the large-v3-turbo model plus a technical-word prompt.
- **Ollama** on port 11434: gemma4:e4b (planner), embeddinggemma (matching), qwen3-vl 2B (locating things in screenshots).
- **Browsers:** Firefox and Chromium with the voxwm extension (`extension/`, `voxwm browser install`). Chromium is controlled through CDP on port 9222.
- **Claude Code voice:** `~/.claude/settings.json` has `voice: {enabled, mode: "tap", autoSubmit: true}`, and `~/.claude/keybindings.json` binds `meta+k` to push-to-talk, so voxwm presses Alt+K. Claude Desktop dictation is Ctrl+D, then Return to send.

## Live-testing rules (the owner's desktop is real)

- **Your windows only:** open everything on a spare workspace (5–8; 1–4 and 9 may hold the owner's windows). Never close, move, resize, type into or send keys to a window you didn't open. Check the focused window before any key or close action.
- **Your processes only:** never stop or message processes or agent sessions you didn't start, including other agents' `agy` processes and the owner's Claude sessions. Never send prompts into the owner's sessions.
- **Take turns:** when several agents test at once, wrap anything that changes focus or sends keys in `flock "$XDG_RUNTIME_DIR/voxwm-live.lock" bash <script>`.
- **Speech:** test speech by playing synthesized clips on the speakers (`espeak-ng -v en-us "…"`, RHVoice). Speaker sound reaches the mic late and quiet, so the first word is often clipped. That's the test setup, not a bug.
- **Clean up:** leave the owner's daemon off (`voxwm off`), close what you opened, and end on `swaymsg workspace 1`.

## Git

- **Repo:** `Goshenkata/voxwm` on GitHub, private.
- **Branches:** feature work goes on branches with PRs, and `main` stays releasable.
- **Commits:** small, logical, no attribution lines. Don't force-push or merge without the owner's say-so.
