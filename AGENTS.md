# voxwm: notes for coding agents

Read this first. It's what an agent needs to pick up work on voxwm without the conversation history it was built in. `README.md` covers usage and setup. The current work in progress and its plan are in `.work/HANDOFF.md`, which is local and not committed.

## What voxwm is

A local voice-control daemon for i3 and Sway. Everything runs on the machine.

- **Pipeline:** PipeWire mic → Silero voice detection (`src/audio/`) → whisper.cpp `whisper-server` speech-to-text (`src/stt/`) → intent. Intent tries cheap regex rules first (`src/intent/rules.ts`, ~0.1 s), then falls back to a local Ollama planner (`src/intent/planner.ts`, gemma4:e4b) → typed actions (`src/actions/schema.ts` + `handlers.ts`) → the window manager and input tools (`src/desktop/`).
- **The planner's input** is a text "desktop view" (`voxwm view` prints it): system facts, workspaces and windows, and under each window what its integration knows (`src/integrations/`: browser tabs, numbered page elements and a `media:` line, kitty terminal output, agent sessions, VS Code folder and open editors).
- **It's an agent loop, not one shot** (`src/daemon/rounds.ts`). Each round re-reads the view, the planner replies `{check, steps, finish?}`, and the loop runs until `finish` says success or failure, or a limit hits (`agent:` settings: 8 rounds, 45 s, stop when nothing changes, 2 failed rounds). "keep going" resumes, "stop" aborts. Rules answer single-step commands without the planner. One model only (gemma4:e4b): the owner asked not to load a second planner model.
- **What stops before the planner:** quiet clips (`vad.min_peak_rms`), cut-off starts and chatter (`src/intent/fragments.ts`). Never put a whole command such as "go to workspace" in `whisper.prompt`: the speech model repeats it for noise and drops the real ending.
- **Screenshots are on demand** (`planner.vision`): attached after a `look` or a failure. On every call they cost 0.4-0.7 s and made Gemma click unrelated page items.
- **Browser not open or still starting:** `open_url` and `web_search` open the default browser and wait for its extension (`readyBrowser` in `src/actions/handlers.ts`).
- **Page elements** are listed as `[n] role "name"` (extension in Firefox and Chromium, `data-voxwm-ref`). Numbers change with every view, so the loop acts with the numbering the planner saw, and history lines name the element instead of its number (`nameRefs`); reusing stale numbers made Gemma fail every scenario. History also leaves out the planner's own earlier checks: Gemma copied them ("still on the results page") instead of reading the new view.
- **Prompt changes need measuring:** at temperature 0 a single reworded rule can flip several cases. After any change to `systemPrompt` or action descriptions, run `VOXWM_AGENT_RUNS=5 VOXWM_INTEGRATION=1 npx vitest run test/integration/agent.test.ts` (25 cases; 25/25 on 2026-12-20) and `node scripts/bench-planner.ts gemma4:e4b` (16/18).
- **Chat apps with their own voice input** (Claude Code, Claude Desktop) are voice targets (`src/integrations/dictation.ts`). When you start talking in one, voxwm presses the app's own dictation key, presses it again when you stop, then the `after` keys (e.g. Return). voxwm never types the dictation itself. Speech starting with "computer" is a desktop command instead, and the dictation is cancelled.
- **Browsers:** the extension (`extension/background.js`, Firefox MV2 and Chromium MV3) reaches voxwm through native messaging (`src/browser/bridge.ts`); Chromium is also driven over CDP (`src/browser/page.ts`, port 9222). Tabs, page elements, clicks, typing, `history` back/forward and `media` (play/pause/seek/mute/next) all go through it, with key fallbacks.
- **VS Code:** a companion extension (`extension-vscode/`, plain JS) listens on `$XDG_RUNTIME_DIR/voxwm-vscode-<pid>.sock`; `src/integrations/vscode.ts` pairs it with sway windows by title. Actions `open_file` (an exact file name wins over fuzzy), `go_to_line`, `go_to_symbol`; rules fire only while VS Code is focused. Install with `voxwm vscode install`, which packs a `.vsix` and runs `code --install-extension` (a hand-copied folder is ignored by VS Code).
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

- `npm run -s check`: tsc plus Biome lint, over `src/`, `test/`, `scripts/` and both extensions. Biome runs the recommended preset plus no-floating/misused-promises, no-console (allowed only in the CLI output files `src/main.ts`, `src/daemon/tools.ts`, `scripts/`, `test/integration/`), unused variables/imports, `useConst` and no `!` assertions. `npx biome check --write .` formats and applies safe fixes.
- Scenario tests for the agent loop: `test/scenarios.test.ts` (scripted planner over a fake world in `test/scenarios/world.ts`) and `VOXWM_INTEGRATION=1 npx vitest run test/integration/agent.test.ts` (real Gemma; it passed 15/15 at the stage-2 merge).
- `npx vitest run`: unit tests. Integration speech tests: `npm run -s test:integration` (needs whisper-server and RHVoice/espeak-ng).
- `voxwm doctor`: checks tools, servers and models.
- `voxwm plan "<text>"` shows a plan without running it; `voxwm run "<text>"` runs it through the daemon; `voxwm view` prints the planner's view. One-shot CLI commands must `process.exit` when done: a CDP connection to Chromium otherwise keeps them alive forever.
- `~/.local/bin/voxwm` is a symlink to this checkout's `src/main.ts` (Node 26 runs .ts directly). A second daemon for testing: `VOXWM_SOCKET=$XDG_RUNTIME_DIR/voxwm-test.sock node src/main.ts daemon`. It starts off and doesn't listen until turned on.

## The owner's machine

- **Desktop:** Arch Linux, Sway (i3 also installed and supported), single 1920x1200 screen. Terminal is kitty with remote control (`allow_remote_control socket-only`, `listen_on unix:${XDG_RUNTIME_DIR}/kitty`); sockets are `$XDG_RUNTIME_DIR/kitty-<pid>`.
- **Input tools:** wtype for typing, ydotool (user service with a retry override) for holding keys and scrolling, grim for screenshots.
- **Speech:** `whisper-server` runs as a systemd user service on port 8178 with the large-v3-turbo model plus a technical-word prompt.
- **Ollama** on port 11434: gemma4:e4b (planner and vision), embeddinggemma (matching).
- **GPU memory:** `src/daemon/models.ts` loads speech and planner when voxwm turns on and unloads every model after `models.unload_after_off_ms` (3 minutes) off, or when the daemon quits. Speech loads first, because Ollama can spill to the CPU and speech can't. The servers' own 30-minute idle limits still apply while it's on.
- **Browsers:** Firefox and Chromium with the voxwm extension (`extension/`, `voxwm browser install`). Chromium is controlled through CDP on port 9222 (`~/.config/chromium-flags.conf` loads the extension and opens the port). The Firefox `.xpi` is installed system-wide, which needs the owner's sudo after every extension change: `sudo install -Dm644 ~/.local/share/voxwm/extension/voxwm-firefox.xpi "/usr/lib/mozilla/extensions/{ec8030f7-c20a-464f-9b0e-13a3a9e97384}/voxwm@voxwm.local.xpi"`, then restart Firefox. Firefox blocks YouTube autoplay even for real input until the owner allows it for the site.
- **VS Code** (`/bin/code`, app_id `com.microsoft.VSCode`) has the voxwm companion extension installed.
- **Claude Code voice:** `~/.claude/settings.json` has `voice: {enabled, mode: "tap", autoSubmit: true}`, and `~/.claude/keybindings.json` binds `meta+k` to push-to-talk, so voxwm presses Alt+K. Claude Desktop dictation is Ctrl+D, then Return to send.

## Live-testing rules (the owner's desktop is real)

- **Your windows only:** open everything on a spare workspace (5–8; 1–4 and 9 may hold the owner's windows). Never close, move, resize, type into or send keys to a window you didn't open. Check the focused window before any key or close action.
- **Your processes only:** never stop or message processes or agent sessions you didn't start, including other agents' `agy` processes and the owner's Claude sessions. Never send prompts into the owner's sessions.
- **Take turns:** when several agents test at once, wrap anything that changes focus or sends keys in `flock "$XDG_RUNTIME_DIR/voxwm-live.lock" bash <script>`.
- **Media keys reach everything:** with no browser focused, "play"/"pause" press system media keys, which toggle the owner's video in another workspace. Only test media with your own browser window focused, and check it still exists first.
- **Speech:** test speech by playing synthesized clips on the speakers (`espeak-ng -v en-us "…"`, RHVoice). Speaker sound reaches the mic late and quiet, so the first word is often clipped. That's the test setup, not a bug.
- **Clean up:** leave the owner's daemon off (`voxwm off`), close what you opened, and end on `swaymsg workspace 1`.

## Git

- **Repo:** `Goshenkata/voxwm` on GitHub, private.
- **Branches:** feature work goes on branches with PRs, and `main` stays releasable.
- **Commits:** small, logical, no attribution lines. Don't force-push or merge without the owner's say-so.
